// KeePass 2 databases (.kdbx): KDBX 3.1 and 4.x read, KDBX 4 written, with kdbxweb (KeeWeb, MIT) for the format and
// its encryption and hash-wasm's Argon2 for the key. An item goes to an entry the way KeePassXC's own Bitwarden import
// maps one (keepassxreboot/keepassxc src/format/BitwardenReader.cpp), and an entry comes back the same way round, so
// what KeePassXC made from a Bitwarden export reads as it went, and a round trip through KeePassXC keeps what KeePass
// has a place for:
//   name, notes            Title, Notes
//   favourite              the tag Favorite
//   folders                groups, nested at each / as Bitwarden names nested folders
//   login                  UserName, Password, URL and the further websites as KP2A_URL_1, _2…; the one-time code as an
//                          otpauth:// link in otp, KeePassXC's own (encoder=steam for a Steam code); a passkey as
//                          KeePassXC's KPEX_PASSKEY_ attributes
//   card, identity, SSH key  their fields as card_…, identity_…, sshKey_… attributes, the secret ones protected
//   custom fields          attributes, hidden ones protected; a linked one as KeePass' placeholder for its field
//   attachments            the entry's attachments
//   password history       earlier versions of the entry, each with its password, dated when it was last used
//   creation and revision  the entry's creation and modification times
// An entry with no username, password, website, code or passkey comes in as a secure note.
'use strict';

const KeePass = (() => {
	const {Kdbx, KdbxEntry, KdbxError, Credentials, ProtectedValue, Consts, VarDictionary, Int64} = kdbxweb;

	// Argon2 as the database asks for it: hash-wasm makes version 1.3, the one KeePass and KeePassXC write, and the memory
	// is held to Bitwarden's most (1 GiB), as more than that can take a phone's browser down. Anything else isn't read.
	const MAX_ARGON2_KIB = 1024 * 1024;
	kdbxweb.CryptoEngine.setArgon2Impl((password, salt, memory, iterations, length, parallelism, type, version) => {
		if (version != 0x13 || memory > MAX_ARGON2_KIB)
			return Promise.reject(new KdbxError(Consts.ErrorCodes.Unsupported, 'argon2'));
		let argon2 = type == kdbxweb.CryptoEngine.Argon2TypeArgon2d ? hashwasm.argon2d : hashwasm.argon2id;
		return argon2({password: new Uint8Array(password), salt: new Uint8Array(salt), iterations: iterations, parallelism: parallelism,
			memorySize: memory, hashLength: length, outputType: 'binary'}).catch(() => {
			throw new KdbxError(Consts.ErrorCodes.Unsupported, 'argon2');
		});
	});

	// kdbxweb takes every tab out of the XML before it reads it, and so out of notes and the other text that isn't protected:
	// each goes to it as the character reference that reads as a tab (XML 1.0, 4.1)
	const parseXml = kdbxweb.XmlUtils.parse;
	kdbxweb.XmlUtils.parse = xml => parseXml(xml.replace(/\t/g, '&#9;'));

	// what the export's key is made with: Bitwarden's own Argon2id settings, which KeePassXC opens in a moment
	const ARGON2 = {memory: 64 * 1024 * 1024, iterations: 3, parallelism: 4};

	const CARD = ['cardholderName', 'brand', 'number', 'expMonth', 'expYear', 'code'];
	const IDENTITY = ['title', 'firstName', 'middleName', 'lastName', 'username', 'company', 'email', 'phone', 'ssn', 'passportNumber',
		'licenseNumber', 'address1', 'address2', 'address3', 'city', 'state', 'postalCode', 'country'];
	const SSH = ['privateKey', 'publicKey', 'keyFingerprint'];
	// the attribute prefixes for the item types KeePass has no place for, as KeePassXC names them
	const PREFIXED = [{type: 3, prefix: 'card_', key: 'card', fields: CARD}, {type: 4, prefix: 'identity_', key: 'identity', fields: IDENTITY},
		{type: 5, prefix: 'sshKey_', key: 'sshKey', fields: SSH}];
	const PASSKEY = {id: 'KPEX_PASSKEY_CREDENTIAL_ID', key: 'KPEX_PASSKEY_PRIVATE_KEY_PEM', rp: 'KPEX_PASSKEY_RELYING_PARTY',
		user: 'KPEX_PASSKEY_USERNAME', handle: 'KPEX_PASSKEY_USER_HANDLE'};
	const PEM = ['-----BEGIN PRIVATE KEY-----', '-----END PRIVATE KEY-----'];
	// a P-256 key's PKCS #8 AlgorithmIdentifier, id-ecPublicKey with prime256v1 (RFC 5480): Bitwarden's passkeys have no other
	const P256 = atob('MBMGByqGSM49AgEGCCqGSM49AwEH');
	const FAVORITE = 'Favorite';
	const STANDARD = ['Title', 'UserName', 'Password', 'URL', 'Notes'];
	// a linked custom field as the placeholder KeePass puts the field it is linked to in with (Bitwarden's LinkedIdType)
	const LINKED = {100: '{USERNAME}', 101: '{PASSWORD}', 413: '{USERNAME}'};

	const isDb = bytes => bytes.length >= 8 && bytes[0] == 0x03 && bytes[1] == 0xd9 && bytes[2] == 0xa2 && bytes[3] == 0x9a;
	const iso = date => date instanceof Date && ! isNaN(date.getTime()) ? date.toISOString() : null;
	const date = text => {
		let d = text ? new Date(text) : null;
		return d && ! isNaN(d.getTime()) ? d : new Date();
	};
	const value = v => v instanceof ProtectedValue ? v.getText() : v == null ? '' : String(v);
	// what is written as plain text (a name, an unprotected value), without the control characters XML 1.0 (2.2) can't
	// hold, as KeePass and KeePassXC write it: KeePassXC won't open a database whose XML has one
	const plain = v => (v == null ? '' : String(v)).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g, '');
	const toBase64Url = text => text.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
	const fromBase64Url = text => {
		let b = text.replace(/-/g, '+').replace(/_/g, '/');
		return b + '='.repeat((4 - b.length % 4) % 4);
	};

	// ------------------------------------------------------------ reading

	// Says why a file isn't a database this app reads, before its password is asked for: it isn't one at all, or it is a
	// KeePass 1 database (.kdb), which KeePassXC imports, or KDBX before 3.0, which kdbxweb doesn't read
	function check(bytes) {
		if (! isDb(bytes))
			throw new Error(t('notKdbx'));
		if (bytes[4] != 0x67 || bytes[5] != 0xfb || bytes[6] != 0x4b || bytes[7] != 0xb5)
			throw new Error(t('kdbxUnsupported'));
		if (bytes.length < 12)
			throw new Error(t('kdbxDamaged'));
		if (bytes[10] + bytes[11] * 256 < 3)
			throw new Error(t('kdbxUnsupported'));
	}

	// The database, opened with the password and key file given; null if they don't open it. With no password, as KeePassXC
	// tries: the key file alone, then the empty password KeePass 2 and keepassxc-cli can lock a database with.
	async function open(buffer, password, keyFile) {
		check(new Uint8Array(buffer));
		if (password)
			return unlock(buffer, password, keyFile);
		return keyFile && await unlock(buffer, null, keyFile) || unlock(buffer, '', keyFile);
	}

	// Anything but a wrong key that keeps it from opening is told in the app's words
	async function unlock(buffer, password, keyFile) {
		let secret = () => password == null ? null : ProtectedValue.fromString(password);
		let credentials = new Credentials(secret(), keyFile || null);
		try {
			await credentials.ready;
		} catch (e) {
			// a key file that isn't one (a KeePass XML key file whose check fails) can't open it, as any other wrong one
			if (! (e instanceof KdbxError && e.code == Consts.ErrorCodes.InvalidArg))
				return null;
			// but other XML (a picture in SVG, say) is hashed, as KeePass and KeePassXC hash any other file they're given; a
			// hash is 32 bytes, which kdbxweb takes as the key itself
			credentials = new Credentials(secret(), new Uint8Array(await kdbxweb.CryptoEngine.sha256(keyFile)));
			await credentials.ready;
		}
		try {
			return await Kdbx.load(buffer, credentials);
		} catch (e) {
			let code = e instanceof KdbxError ? e.code : null;
			if (code == Consts.ErrorCodes.InvalidKey)
				return null;
			throw new Error(code == Consts.ErrorCodes.InvalidVersion || code == Consts.ErrorCodes.Unsupported ? t('kdbxUnsupported') : t('kdbxDamaged'));
		}
	}

	// The one-time code an entry keeps, in the first of the ways KeePassXC reads one (Entry::updateTotp): KeeTrayTOTP's
	// TOTP Seed and TOTP Settings, otp (an otpauth:// link, or KeeOtp's key=…&size=…&step=…), or KeePass' own TimeOtp-
	// attributes. Stored as the link KeePassXC writes for it, the Bitwarden way (storedCode). Takes the attributes it read.
	function takeCode(fields, title, username) {
		let take = name => {
			let v = value(fields.get(name));
			fields.delete(name);
			return v.trim();
		};
		let link = (secret, digits, period, algorithm, steam) => {
			let label = encodeURIComponent(title || 'KeePassXC');
			return 'otpauth://totp/' + label + ':' + encodeURIComponent(username || 'none') + '?secret=' + encodeURIComponent(secret.replace(/[\s=]/g, ''))
				+ '&period=' + (period || 30) + '&digits=' + (steam ? 5 : digits || 6) + '&issuer=' + label + (steam ? '&encoder=steam' : '')
				+ (algorithm && algorithm != 'SHA1' ? '&algorithm=' + algorithm : '');
		};
		let hash = name => {
			let n = (name || '').toUpperCase().replace(/^HMAC-/, '').replace('-', '');
			return ['SHA256', 'SHA512'].includes(n) ? n : 'SHA1';
		};
		let code = null;
		if (fields.has('TOTP Settings')) {
			let [step, digits] = take('TOTP Settings').split(';');
			let seed = take('TOTP Seed');
			if (seed)
				code = link(seed, parseInt(digits, 10), parseInt(step, 10), null, digits == 'S');
		} else if (fields.has('otp')) {
			let otp = take('otp');
			let keeOtp = /^otpauth:/i.test(otp) ? null : new URLSearchParams(otp);
			code = keeOtp && keeOtp.has('key') ? link(keeOtp.get('key'), parseInt(keeOtp.get('size'), 10), parseInt(keeOtp.get('step'), 10), hash(keeOtp.get('otpHashMode'))) : otp;
		} else if (fields.has('TimeOtp-Secret-Base32')) {
			let secret = take('TimeOtp-Secret-Base32');
			code = link(secret, parseInt(take('TimeOtp-Length'), 10), parseInt(take('TimeOtp-Period'), 10), hash(take('TimeOtp-Algorithm')));
		}
		return code ? Formats.storedCode(code) || code : null;
	}

	// KeePassXC's passkey attributes as Bitwarden keeps a passkey: its key as PKCS #8 in base64url, a 16-byte credential
	// id as a GUID and any other as b64.<base64url>. What KeePassXC doesn't keep is given as Bitwarden gives a new one.
	function takePasskey(fields, entry) {
		let pem = value(fields.get(PASSKEY.key));
		if (! pem.includes(PEM[0]))
			return null;
		// KeePassXC's Ed25519 and RSA ones stay as its attributes
		let der = '';
		try {
			der = atob(pem.replace(PEM[0], '').replace(PEM[1], '').replace(/\s/g, ''));
		} catch (e) {}
		if (! der.includes(P256))
			return null;
		let get = name => {
			let v = value(fields.get(name));
			fields.delete(name);
			return v;
		};
		let keyValue = toBase64Url(get(PASSKEY.key).replace(PEM[0], '').replace(PEM[1], '').replace(/\s/g, ''));
		let id = get(PASSKEY.id), raw = null;
		try {
			raw = Uint8Array.from(atob(fromBase64Url(id)), c => c.charCodeAt(0));
		} catch (e) {}
		let hex = raw ? [...raw].map(b => b.toString(16).padStart(2, '0')).join('') : '';
		let credentialId = raw && raw.length == 16 ? [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-') : 'b64.' + id;
		let userName = get(PASSKEY.user);
		return {credentialId: credentialId, keyType: 'public-key', keyAlgorithm: 'ECDSA', keyCurve: 'P-256', keyValue: keyValue, rpId: get(PASSKEY.rp),
			userHandle: get(PASSKEY.handle), userName: userName, counter: '0', rpName: null, userDisplayName: null, discoverable: 'true',
			creationDate: iso(entry.times.creationTime) || new Date().toISOString()};
	}

	// what an earlier version of an entry holds that the next one doesn't, other than its password: a field's value or a file
	const dropped = (earlier, next) => [...earlier.fields].some(([k, v]) => k != 'Password' && value(v) != '' && value(v) != value(next.fields.get(k)))
		|| [...earlier.binaries].some(([k, b]) => ! next.binaries.has(k) || (b && b.hash) != (next.binaries.get(k) || {}).hash);

	// An entry as an item, with its attachments ({itemId, fileName, bytes}) and whether it held something this app has no
	// place for: tags but the favourite (and the passkey's), an expiry date, its own Auto-Type sequence or windows, or what an
	// earlier version held but the password
	function itemOf(entry, folderId) {
		let fields = new Map(entry.fields);
		let has = name => value(fields.get(name)) != '';
		// KeePassXC's own import puts an identity's name and its address together, as identity_name and identity_address
		let typed = PREFIXED.find(p => p.fields.concat(p.key == 'identity' ? ['name', 'address'] : []).some(f => fields.has(p.prefix + f)));
		let login = ! typed && (['UserName', 'Password', 'URL', 'otp', 'TOTP Seed', 'TimeOtp-Secret-Base32', PASSKEY.key].some(has)
			|| [...fields.keys()].some(k => /^KP2A_URL_\d+$/.test(k)));
		let item = Types.blank(typed ? typed.type : login ? 1 : 2, folderId);
		let take = name => {
			let v = value(fields.get(name));
			fields.delete(name);
			return v;
		};
		item.name = take('Title');
		let notes = take('Notes');
		if (notes != '')
			item.notes = notes;
		item.favorite = entry.tags.some(tag => tag.toLowerCase() == FAVORITE.toLowerCase());
		item.creationDate = iso(entry.times.creationTime) || item.creationDate;
		item.revisionDate = iso(entry.times.lastModTime) || item.revisionDate;
		if (login) {
			let d = item.login, username = value(fields.get('UserName'));
			let totp = takeCode(fields, item.name, username);
			if (totp)
				d.totp = totp;
			for (let [key, name] of [['username', 'UserName'], ['password', 'Password']]) {
				let v = take(name);
				if (v != '')
					d[key] = v;
			}
			let more = [...fields.keys()].filter(k => /^KP2A_URL_\d+$/.test(k)).sort((a, b) => parseInt(a.substring(9), 10) - parseInt(b.substring(9), 10));
			for (let uri of [take('URL')].concat(more.map(take)))
				if (uri.trim() != '')
					d.uris.push({uri: uri});
			let passkey = takePasskey(fields, entry);
			if (passkey)
				d.fido2Credentials.push(passkey);
		} else if (typed) {
			for (let f of typed.fields)
				if (fields.has(typed.prefix + f)) {
					let v = take(typed.prefix + f);
					if (v != '')
						item[typed.key][f] = v;
				}
			// an identity's username is the entry's, as KeePassXC's import puts it
			if (typed.key == 'identity' && ! item.identity.username && has('UserName'))
				item.identity.username = take('UserName');
		}
		// the rest, as custom fields: protected ones hidden, and a placeholder for one of the item's own fields linked to it
		let linkable = Types.linkable(item);
		let placeholder = f => LINKED[f.id] || '{S:' + (PREFIXED.find(p => p.key == Types.of(item).key) || {prefix: ''}).prefix + f.field + '}';
		for (let [name, v] of fields) {
			let text = value(v);
			if (STANDARD.includes(name) && text == '')
				continue;
			let linked = linkable.find(f => placeholder(f) == text);
			item.fields.push(linked ? {name: name, value: null, type: 3, linkedId: linked.id} : {name: name, value: text, type: v instanceof ProtectedValue ? 1 : 0});
		}
		// earlier versions in the order they were made (KeePass keeps them oldest first, KeePassXC's Bitwarden import newest
		// first), as Bitwarden's earlier passwords, newest first: each password that was changed, dated as KeePassXC's import
		// dates one, by its version
		let versions = entry.history.slice().sort((a, b) => (a.times.lastModTime || 0) - (b.times.lastModTime || 0)).concat([entry]);
		let lost = entry.tags.some(tag => ! [FAVORITE.toLowerCase(), 'passkey'].includes(tag.toLowerCase())) || entry.times.expires === true
			|| !! entry.autoType.defaultSequence || entry.autoType.items.length > 0;
		for (let i = 0; i < versions.length - 1; i++) {
			let password = value(versions[i].fields.get('Password'));
			if (password != '' && password != value(versions[i + 1].fields.get('Password')))
				item.passwordHistory.unshift({lastUsedDate: iso(versions[i].times.lastModTime) || item.revisionDate, password: password});
			if (dropped(versions[i], versions[i + 1]))
				lost = true;
		}
		let attachments = [...entry.binaries].map(([fileName, b]) => {
			let data = b && b.value !== undefined ? b.value : b;
			return {itemId: item.id, fileName: fileName, bytes: data instanceof ProtectedValue ? data.getBinary() : new Uint8Array(data)};
		});
		return {item: item, attachments: attachments, lost: lost};
	}

	// What an opened database brings, as an import does: its groups as folders by the path of their names, its entries as
	// items, their attachments. Its recycle bin is left out, as KeePassXC's own HTML export leaves it, and counted.
	function read(db) {
		let incoming = {folders: [], collections: [], items: [], attachments: [], unmatched: [], missing: [], recycled: 0, lost: 0};
		let bin = db.meta.recycleBinEnabled !== false && db.meta.recycleBinUuid && ! db.meta.recycleBinUuid.empty ? db.meta.recycleBinUuid : null;
		let add = (entries, folderId) => {
			for (let e of entries) {
				let r = itemOf(e, folderId);
				incoming.items.push(r.item);
				incoming.attachments.push(...r.attachments);
				if (r.lost)
					incoming.lost++;
			}
		};
		let walk = (group, path) => {
			for (let g of group.groups) {
				if (bin && g.uuid.equals(bin)) {
					incoming.recycled += [...g.allEntries()].length;
					continue;
				}
				// a group with no name is named as Bitwarden's KeePass import names one
				let name = (path ? path + '/' : '') + (g.name || '-');
				incoming.folders.push({id: g.uuid.id, name: name});
				add(g.entries, g.uuid.id);
				walk(g, name);
			}
		};
		let root = db.getDefaultGroup();
		add(root.entries, null);
		walk(root, '');
		return incoming;
	}

	// ------------------------------------------------------------ writing

	// What an item holds that KeePass has no place for, so the export leaves it out or keeps it as text: re-prompt,
	// websites' match rules, HTTP authentication, an archive date, checkbox fields, collections, more than KeePassXC keeps
	// of a passkey, the details of a kind of item KeePassXC doesn't have, and the kind of an item with none of its kind's
	// own fields filled (a login's username aside, an identity's), which comes back as a secure note or a login
	function leftOut(vault) {
		return vault.items.filter(i => {
			let ty = Types.of(i), login = i.login || {}, d = i[ty.key] && typeof i[ty.key] == 'object' ? i[ty.key] : {};
			return i.reprompt == 1 || i.archivedDate || (i.collectionIds || []).length > 0 || ty.key == 'unknown'
				|| PREFIXED.some(p => p.key == ty.key) && ! ty.fields.some(f => f.name != 'username' && d[f.name] != null && d[f.name] !== '')
				|| (i.fields || []).some(f => f && f.type == 2) || ty.key == 'login' && ((login.uris || []).some(u => u && u.match != null)
				|| login.httpAuthenticationEnabled === true || (login.fido2Credentials || []).length > 0
				|| ! (login.username || login.password || login.totp || (login.uris || []).some(u => u && u.uri)));
		});
	}

	// KeePass' attribute names are one of a kind on an entry: a second of a name gets a number, as does a file
	function unique(name, taken, file) {
		let dot = file ? name.lastIndexOf('.') : -1;
		let out = name;
		for (let n = 1; taken.has(out); n++)
			out = dot > 0 ? name.substring(0, dot) + '_' + n + name.substring(dot) : name + '_' + n;
		taken.add(out);
		return out;
	}

	// The one-time code as KeePassXC writes it in otp: a Steam code with its encoder, a key as a link with its settings,
	// a link as it is; anything else as it is too, so nothing is lost
	function codeOf(item, totp) {
		let p = Totp.parse(totp), username = item.login.username;
		if (p == null || /^otpauth:/i.test(totp.trim()) && ! p.steam)
			return totp.trim();
		let label = encodeURIComponent(p.steam ? 'Steam' : item.name || 'KeePassXC');
		return 'otpauth://totp/' + label + ':' + encodeURIComponent(username || 'none') + '?secret=' + Totp.base32Encode(p.secret)
			+ '&period=' + p.period + '&digits=' + p.digits + '&issuer=' + label + (p.steam ? '&encoder=steam' : '')
			+ (p.algorithm != 'SHA1' ? '&algorithm=' + p.algorithm : '');
	}

	async function fillEntry(db, entry, item, readAttachment, skipped) {
		let ty = Types.of(item);
		let d = item[ty.key] && typeof item[ty.key] == 'object' ? item[ty.key] : {};
		let taken = new Set(STANDARD);
		let set = (name, v, secret) => {
			if (v == null || v === '')
				return;
			name = unique(plain(name), taken);
			entry.fields.set(name, secret ? ProtectedValue.fromString(String(v)) : plain(v));
		};
		let text = v => v == null ? '' : String(v);
		entry.fields.set('Title', plain(item.name));
		entry.fields.set('Notes', plain(item.notes));
		if (ty.key == 'login') {
			entry.fields.set('UserName', plain(d.username));
			entry.fields.set('Password', ProtectedValue.fromString(text(d.password)));
			let uris = (d.uris || []).filter(u => u && u.uri);
			if (uris.length > 0)
				entry.fields.set('URL', plain(uris[0].uri));
			uris.slice(1).forEach((u, i) => set('KP2A_URL_' + (i + 1), u.uri));
			if (d.totp)
				set('otp', codeOf(item, String(d.totp)), true);
			let passkey = (d.fido2Credentials || [])[0];
			if (passkey) {
				let id = String(passkey.credentialId || '');
				let hex = id.replace(/-/g, '');
				set(PASSKEY.id, id.startsWith('b64.') ? id.substring(4) : /^[0-9a-f]{32}$/i.test(hex)
					? toBase64Url(btoa(String.fromCharCode(...hex.match(/../g).map(h => parseInt(h, 16))))) : id, true);
				set(PASSKEY.key, PEM[0] + fromBase64Url(String(passkey.keyValue || '')) + PEM[1], true);
				set(PASSKEY.rp, passkey.rpId);
				set(PASSKEY.user, passkey.userName);
				set(PASSKEY.handle, passkey.userHandle, true);
				entry.tags.push('Passkey');
			}
		} else if (ty.key == 'unknown') {
			// a kind KeePassXC doesn't have: its details as attributes named as KeePassXC names a card's, kept as text
			for (let [key, data] of Object.entries(item))
				if (! Formats.SHARED.has(key) && data && typeof data == 'object' && ! Array.isArray(data))
					for (let [f, v] of Object.entries(data))
						if (typeof v == 'string' || typeof v == 'number')
							set(key + '_' + f, v, true);
		} else {
			let p = PREFIXED.find(x => x.key == ty.key);
			for (let f of ty.fields)
				if (ty.key == 'identity' && f.name == 'username')
					entry.fields.set('UserName', plain(d.username));
				else if (p)
					set(p.prefix + f.name, d[f.name], f.kind.startsWith('secret'));
		}
		let linkable = Types.linkable(item);
		let prefix = (PREFIXED.find(x => x.key == ty.key) || {prefix: ''}).prefix;
		for (let f of item.fields || []) {
			if (f == null)
				continue;
			let linked = f.type == 3 ? linkable.find(l => l.id == f.linkedId) : null;
			let v = linked ? LINKED[linked.id] || '{S:' + prefix + linked.field + '}' : text(f.value);
			let name = plain(f.name) || t('unnamedField');
			// one named as a standard field a card, identity or SSH key leaves empty, such as Password, goes there, and comes back,
			// as its card_… attributes keep it from being read as a login; a note's gets a number like any other second name
			let slot = prefix != '' && [...entry.fields.keys()].some(k => k.startsWith(prefix))
				&& (ty.key == 'identity' ? ['Password', 'URL'] : ['UserName', 'Password', 'URL']).includes(name) && value(entry.fields.get(name)) == '';
			if (! slot)
				name = unique(name, taken);
			entry.fields.set(name, f.type == 1 ? ProtectedValue.fromString(v) : plain(v));
		}
		if (item.favorite)
			entry.tags.push(FAVORITE);
		entry.times.creationTime = date(item.creationDate);
		entry.times.lastModTime = date(item.revisionDate);
		entry.times.lastAccessTime = entry.times.lastModTime;
		let files = new Set();
		for (let a of item.attachments || []) {
			let bytes;
			try {
				bytes = await readAttachment(item.id, a.id, a.size);
			} catch (e) {
				skipped.push({item: item, fileName: a.fileName});
				continue;
			}
			entry.binaries.set(unique(plain(a.fileName) || '_', files, true), await db.createBinary(bytes));
		}
		// earlier passwords as earlier versions of the entry, oldest first, each the entry as it is with that password
		for (let h of (item.passwordHistory || []).slice().reverse()) {
			if (h == null || ! h.password)
				continue;
			let version = new KdbxEntry();
			version.copyFrom(entry);
			version.fields.set('Password', ProtectedValue.fromString(String(h.password)));
			version.times.lastModTime = date(h.lastUsedDate);
			version.times.lastAccessTime = version.times.lastModTime;
			entry.history.push(version);
		}
	}

	// The vault as a KDBX 4 database, locked with the password: its folders as groups, an item without one in a group named
	// after its first collection, as KeePassXC's import has it. Gives {bytes, skipped}: the attachments that couldn't be read.
	async function write(vault, password, readAttachment) {
		let db = Kdbx.create(new Credentials(ProtectedValue.fromString(password)), t('appName'));
		db.setKdf(Consts.KdfId.Argon2id);
		db.header.kdfParameters.set('M', VarDictionary.ValueType.UInt64, new Int64(ARGON2.memory));
		db.header.kdfParameters.set('I', VarDictionary.ValueType.UInt64, new Int64(ARGON2.iterations));
		db.header.kdfParameters.set('P', VarDictionary.ValueType.UInt32, ARGON2.parallelism);
		let root = db.getDefaultGroup();
		// no recycle bin until something is deleted, as KeePassXC makes one, so it doesn't come back here as a folder
		root.groups = root.groups.filter(g => ! g.uuid.equals(db.meta.recycleBinUuid));
		db.meta.recycleBinUuid = new kdbxweb.KdbxUuid();
		let groups = new Map();
		let groupFor = path => {
			let group = root, at = '';
			for (let part of plain(path).split('/').filter(Boolean)) {
				at += '/' + part;
				if (! groups.has(at))
					groups.set(at, db.createGroup(group, part));
				group = groups.get(at);
			}
			return group;
		};
		let byId = new Map();
		for (let f of vault.folders)
			byId.set(f.id, groupFor(String(f.name)));
		let collections = new Map((vault.collections || []).map(c => [c.id, c]));
		let skipped = [];
		for (let item of vault.items) {
			let collection = (item.collectionIds || []).map(id => collections.get(id)).find(c => c && typeof c.name == 'string');
			let group = byId.get(item.folderId) || (collection ? groupFor(collection.name) : root);
			await fillEntry(db, db.createEntry(group), item, readAttachment, skipped);
		}
		return {bytes: new Uint8Array(await db.save()), skipped: skipped};
	}

	return {isDb, check, open, read, write, leftOut};
})();
