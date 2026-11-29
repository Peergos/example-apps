// One-time codes: TOTP (RFC 6238) on HOTP (RFC 4226), with the secret in base32 (RFC 4648) as authenticator apps
// show it, and otpauth:// links in Google's Key URI format, which Bitwarden, KeePassXC and Aegis all read. The HMAC
// is the browser's own (WebCrypto), so no library is needed.
'use strict';

const Totp = (() => {
	const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
	const ALGORITHMS = {'SHA1': 'SHA-1', 'SHA256': 'SHA-256', 'SHA512': 'SHA-512'};

	function base32Encode(bytes) {
		let out = '', bits = 0, value = 0;
		for (let b of bytes) {
			value = (value << 8) | b;
			bits += 8;
			while (bits >= 5) {
				out += ALPHABET[(value >>> (bits - 5)) & 31];
				bits -= 5;
			}
		}
		if (bits > 0)
			out += ALPHABET[(value << (5 - bits)) & 31];
		return out;
	}

	// An otpauth:// link's parts: {type, label, get(parameter)}, its type (totp, hotp, steam…) in lower case and its
	// label as it is written, or null for anything else. Read here, not by the browser's URL parser, which reads a link
	// of a scheme it doesn't know as the standard has it only from Chrome and Android's WebView 130: before, such a link
	// has no host, and its type is taken for part of its path. The parameters are form-encoded, as URLSearchParams
	// reads them, and the first of a name counts. Tabs and line breaks are left out, as that parser leaves them out.
	function link(text) {
		let m = /^otpauth:\/\/([^/?#]*)([^?#]*)(?:\?([^#]*))?/i.exec(String(text).trim().replace(/[\t\n\r]/g, ''));
		if (m == null)
			return null;
		// a parameter's name is read in any case, as Bitwarden reads it
		let params = new Map();
		for (let [name, value] of new URLSearchParams(m[3] || ''))
			if (! params.has(name.toLowerCase()))
				params.set(name.toLowerCase(), value);
		return {type: m[1].toLowerCase(), label: m[2].replace(/^\/+/, ''), get: name => params.has(name) ? params.get(name) : null};
	}

	// A key as Bitwarden reads one (bitwarden/sdk-internal, crates/bitwarden-vault/src/totp.rs: decode_b32, as its
	// totp.service.ts did before): the letters of the base32 alphabet in either case, all else left out (spaces, dashes,
	// dots, padding, a 0, 1, 8 or 9 typed by mistake), and whole bytes only. Null when not one byte is left, as that
	// totp.service.ts had it: the SDK shows a code from an empty key, which can't be any site's.
	function key(text) {
		let clean = text.toUpperCase().replace(/[^A-Z2-7]/g, '');
		if (clean.length < 2)
			return null;
		let out = new Uint8Array(Math.floor(clean.length * 5 / 8));
		let bits = 0, value = 0, at = 0;
		for (let c of clean) {
			value = (value << 5) | ALPHABET.indexOf(c);
			bits += 5;
			if (bits >= 8) {
				out[at++] = (value >>> (bits - 8)) & 0xff;
				bits -= 8;
			}
		}
		return out;
	}

	// What is stored in an item's totp, as Bitwarden keeps it: a bare base32 key, a full otpauth:// link, or a
	// steam:// key, read as leniently as Bitwarden reads it, so a code it shows is shown here, the same, but where
	// noted below (an algorithm written with a dash, 0 digits or a period of 0, digits and period read by parseInt, a
	// link of another kind) and for these:
	// - a link with a space before it, which Bitwarden reads as a base32 key and this app, trimmed, as the link;
	// - a no-break space or the like after a link, trimmed here, which Bitwarden reads as part of the last parameter:
	//   an algorithm written last isn't known there (SHA-1);
	// - a parameter given twice, of which the first counts here (link) and the last in Bitwarden;
	// - 10 digits (or more, which both take as 10), where this app gives RFC 4226's code and Bitwarden's SDK, as
	//   released, wraps 10^10 at 32 bits and shows the truncated value modulo 1410065408;
	// - digits or a period of 2^32 or more, which is no number to Bitwarden's SDK, so the usual 6 and 30 s there, and 10
	//   digits, or the period as written, here;
	// - "??" before the parameters, of which the second is left out here (URLSearchParams), where Bitwarden takes it
	//   for part of the first parameter's name, and so doesn't read that one: no code when it is the secret;
	// - a capital written percent-encoded in a parameter's name or in the algorithm (%53ecret, %53HA256), read here as
	//   the letter it is, where Bitwarden, which puts the link in lower case before decoding it, doesn't know the
	//   name (no code without the secret) or the algorithm (SHA-1);
	// - a link of a type other than totp or steam, which gives no code here: Bitwarden reads no type and shows a
	//   time-based code for every one, a wrong one for a link to a code that isn't time-based (an hotp one is counted;
	//   Aegis' yaotp and motp are made their own ways), and one for a type it has never heard of or that is left out;
	// - Aegis' otpauth://steam/ and KeePassXC's encoder=steam, which give the Steam code, where Bitwarden shows digits.
	// Returns {secret, algorithm, digits, period, steam} or null if it isn't usable: no key in it, or a link of another
	// kind or type.
	function parse(value) {
		if (value == null)
			return null;
		let text = String(value).trim();
		if (text == '')
			return null;
		if (/^steam:\/\//i.test(text)) {
			let secret = key(text.substring(8));
			return secret == null ? null : {secret: secret, algorithm: 'SHA1', digits: 5, period: 30, steam: true};
		}
		if (/^otpauth:\/\//i.test(text)) {
			let q = link(text);
			if (q.type != 'totp' && q.type != 'steam')
				return null;
			let secret = key(q.get('secret') || '');
			if (secret == null)
				return null;
			// KeePassXC writes a Steam key as a totp link with encoder=steam
			if (q.type == 'steam' || (q.get('encoder') || '').toLowerCase() == 'steam')
				return {secret: secret, algorithm: 'SHA1', digits: 5, period: 30, steam: true};
			// as Bitwarden has them: an algorithm it doesn't know is SHA-1, more than 10 digits are 10, and digits or a
			// period that aren't a number are the usual 6 and 30 s. Digits and period are read as its older reader
			// (totp.service.ts) read them, by parseInt, so "8.0" or "60s" count as 8 and 60, where its SDK takes them for
			// no number. Not so 0 digits or a period of 0, which Bitwarden reads as 0 digits and a period of 1 s, and here
			// as 6 and 30 s; nor an algorithm written with a dash, as SHA-256: Bitwarden doesn't know it and takes it for
			// SHA-1, where it is read here as the one it names.
			let algorithm = (q.get('algorithm') || '').toUpperCase().replace('-', '');
			let digits = parseInt(q.get('digits'), 10), period = parseInt(q.get('period'), 10);
			return {secret: secret, algorithm: ALGORITHMS[algorithm] ? algorithm : 'SHA1', digits: digits > 10 ? 10 : digits > 0 ? digits : 6,
				period: period > 0 ? period : 30, steam: false};
		}
		// a link of another kind (otpauth-migration://, https://) isn't a key, though its letters would read as one
		if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text))
			return null;
		let secret = key(text);
		return secret == null ? null : {secret: secret, algorithm: 'SHA1', digits: 6, period: 30, steam: false};
	}

	// An otpauth:// link for a key, so a code moves to another app with its settings. The label is "Issuer:account"
	// with each part percent-encoded, and the issuer is repeated as a parameter, as the Key URI format recommends.
	function toUri(value, issuer, account) {
		let p = parse(value);
		if (p == null)
			return null;
		// a link as it is stored, but for the tabs and line breaks its reader leaves out: one line of a list of codes
		if (/^otpauth:\/\//i.test(String(value).trim()))
			return String(value).trim().replace(/[\t\n\r]/g, '');
		let name = issuer || '';
		let who = account || '';
		let label = (name ? encodeURIComponent(name) + ':' : '') + encodeURIComponent(who || name || 'account');
		let q = 'secret=' + base32Encode(p.secret);
		if (name)
			q += '&issuer=' + encodeURIComponent(name);
		if (p.algorithm != 'SHA1')
			q += '&algorithm=' + p.algorithm;
		if (p.digits != 6)
			q += '&digits=' + p.digits;
		if (p.period != 30)
			q += '&period=' + p.period;
		return 'otpauth://totp/' + label + '?' + q;
	}

	async function hotp(secret, counter, algorithm) {
		let key = await crypto.subtle.importKey('raw', secret, {name: 'HMAC', hash: ALGORITHMS[algorithm]}, false, ['sign']);
		let message = new ArrayBuffer(8);
		let view = new DataView(message);
		view.setUint32(0, Math.floor(counter / 0x100000000));
		view.setUint32(4, counter >>> 0);
		let mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
		let offset = mac[mac.length - 1] & 0x0f;
		let binary = ((mac[offset] & 0x7f) << 24) | (mac[offset + 1] << 16) | (mac[offset + 2] << 8) | mac[offset + 3];
		return binary;
	}

	const STEAM_CHARS = '23456789BCDFGHJKMNPQRTVWXY';

	// The code for a parsed key at a time in milliseconds, and how many seconds it has left
	async function code(p, now) {
		let seconds = Math.floor(now / 1000);
		let counter = Math.floor(seconds / p.period);
		let binary = await hotp(p.secret, counter, p.algorithm);
		let text;
		if (p.steam) {
			text = '';
			for (let i = 0; i < 5; i++) {
				text += STEAM_CHARS[binary % STEAM_CHARS.length];
				binary = Math.floor(binary / STEAM_CHARS.length);
			}
		} else {
			text = String(binary % Math.pow(10, p.digits)).padStart(p.digits, '0');
		}
		return {code: text, left: p.period - (seconds % p.period), period: p.period};
	}

	return {base32Encode, link, parse, toUri, code};
})();
