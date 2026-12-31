// The optional master password. Argon2id, at Bitwarden's defaults (64 MiB, 3 passes, 4 lanes), makes a key from it
// that wraps a random vault key; the vault key encrypts vault.json with AES-GCM. Changing the master password wraps the
// same vault key again, so nothing else is written. The Argon2 settings are this app's own, chosen by the file's version
// and never read from the file, so a changed file can't make them weaker. The vault key is kept only in this page's
// memory, as a key the browser won't give out.
//
// A locked vault.json is {format, version, salt, key, data}: key is the vault key encrypted with the master password's
// key, data the vault and its state encrypted with the vault key, both as base64 of a 12-byte IV and the AES-GCM output.
// It has no items list, so a version of this app from before master passwords refuses it rather than saving over it.
// As in Bitwarden, each attachment is encrypted with a key of its own, kept in the vault's state: a file starts with
// MAGIC, then the IV and the AES-GCM output.
'use strict';

const Lock = (() => {
	const FORMAT = 'peergos-passwords-locked';
	const VERSION = 1;
	const ARGON2 = {iterations: 3, memorySize: 64 * 1024, parallelism: 4};
	const MIN_LENGTH = 12;
	const MAGIC = new Uint8Array([0x89, 0x50, 0x57, 0x4c, 0x4b, 0x0d, 0x0a, 0x01]);

	const utf8 = text => new TextEncoder().encode(text);
	// what each encryption is bound to, so a part can't be moved to another place in the file or to another attachment
	const bound = (...parts) => utf8([FORMAT, VERSION, ...parts].map(encodeURIComponent).join('/'));

	function toBase64(bytes) {
		let text = '';
		for (let i = 0; i < bytes.length; i += 0x8000)
			text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
		return btoa(text);
	}

	function fromBase64(text) {
		return Uint8Array.from(atob(text), c => c.charCodeAt(0));
	}

	const useKey = raw => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

	// a fresh 12-byte IV and AES-GCM's output, in that order
	async function seal(key, bytes, ad) {
		let iv = crypto.getRandomValues(new Uint8Array(12));
		return [iv, new Uint8Array(await crypto.subtle.encrypt({name: 'AES-GCM', iv, additionalData: ad}, key, bytes))];
	}

	async function sealed64(key, bytes, ad) {
		let [iv, out] = await seal(key, bytes, ad);
		let all = new Uint8Array(iv.length + out.length);
		all.set(iv);
		all.set(out, iv.length);
		return toBase64(all);
	}

	// null if this key doesn't open it
	async function unseal(key, bytes, ad) {
		try {
			return new Uint8Array(await crypto.subtle.decrypt({name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: ad}, key, bytes.subarray(12)));
		} catch (e) {
			return null;
		}
	}

	// the key the master password makes with this salt; the same password typed on another keyboard gives the same key
	// (NFKC, as NIST SP 800-63B has it)
	async function passwordKey(password, salt) {
		let bits = await hashwasm.argon2id({password: utf8(password.normalize('NFKC')), salt, ...ARGON2, hashLength: 32, outputType: 'binary'});
		let key = await useKey(bits);
		bits.fill(0);
		return key;
	}

	function isLocked(doc) {
		return doc != null && doc.format === FORMAT;
	}

	// the vault key's bytes, opened with the master password, or null if the password is wrong
	async function rawKey(header, password) {
		if (header.version !== VERSION)
			throw new Error(t('lockNewer'));
		let salt, wrapped;
		try {
			salt = fromBase64(header.salt);
			wrapped = fromBase64(header.key);
		} catch (e) {
			throw new Error(t('vaultUnreadable'));
		}
		return unseal(await passwordKey(password, salt), wrapped, bound('key'));
	}

	async function header(raw, password) {
		let salt = crypto.getRandomValues(new Uint8Array(16));
		let key = await sealed64(await passwordKey(password, salt), raw, bound('key'));
		return {format: FORMAT, version: VERSION, salt: toBase64(salt), key};
	}

	// a new vault key, and the header that holds it, wrapped with the master password
	async function create(password) {
		let raw = crypto.getRandomValues(new Uint8Array(32));
		let made = {header: await header(raw, password), key: await useKey(raw)};
		raw.fill(0);
		return made;
	}

	// the vault key, or null if the password is wrong
	async function unlock(header, password) {
		let raw = await rawKey(header, password);
		if (raw == null)
			return null;
		let key = await useKey(raw);
		raw.fill(0);
		return key;
	}

	// the header with the vault key wrapped with a new password, or null if the old one is wrong
	async function rewrap(old, password, newPassword) {
		let raw = await rawKey(old, password);
		if (raw == null)
			return null;
		let made = await header(raw, newPassword);
		raw.fill(0);
		return made;
	}

	async function lockVault(key, header, vault, state) {
		return {...header, data: await sealed64(key, utf8(JSON.stringify({vault, state})), bound('vault'))};
	}

	// the JSON text of {vault, state}, or null if this key doesn't open it: the password was turned off and on again
	// elsewhere
	async function openVault(key, doc) {
		let bytes = await unseal(key, fromBase64(doc.data), bound('vault'));
		return bytes == null ? null : new TextDecoder().decode(bytes);
	}

	// a new key for one attachment, as base64
	function newFileKey() {
		let raw = crypto.getRandomValues(new Uint8Array(32));
		let key = toBase64(raw);
		raw.fill(0);
		return key;
	}

	// a Blob of the parts, not one more copy of a file that can be 500 MB
	async function lockFile(fileKey, bytes, itemId, attachmentId) {
		return new Blob([MAGIC, ...await seal(await useKey(fromBase64(fileKey)), bytes, bound('file', itemId, attachmentId))]);
	}

	// null if this key doesn't open it
	async function openFile(fileKey, bytes, itemId, attachmentId) {
		if (bytes.length < MAGIC.length || MAGIC.some((b, i) => bytes[i] !== b))
			return null;
		return unseal(await useKey(fromBase64(fileKey)), bytes.subarray(MAGIC.length), bound('file', itemId, attachmentId));
	}

	function headerOf(doc) {
		let {data, ...header} = doc;
		return header;
	}

	return {MIN_LENGTH, isLocked, headerOf, create, unlock, rewrap, lockVault, openVault, newFileKey, lockFile, openFile};
})();
