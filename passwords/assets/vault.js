// The vault: one vault.json in the app's own data folder (/peergos-api/v0/data/, permission STORE_APP_DATA),
// holding a plain Bitwarden export as Bitwarden writes it - folders, items and, from an organisation, collections -
// so every item keeps every field, the ones this app doesn't show included. Attachments are files beside it, in
// attachments/<item id>/<attachment id>. Nothing secret is kept anywhere else: not in localStorage, which lives
// outside Peergos. With a master password both are encrypted (lock.js), and the vault key is held here while unlocked:
// an attachment is then in an encrypted copy, sealed/<item id>/<attachment id>/<name>, which the vault's state names.
'use strict';

const Vault = (() => {
	const DATA = '/peergos-api/v0/data/';
	const FILE = 'vault.json';
	let doc = null;
	let queue = Promise.resolve();
	let seenItems = false;
	// whether the vault in use has a master password; its key while unlocked; the header last read, to unlock with
	let sealed = false;
	let key = null;
	let lastHeader = null;
	class Locked extends Error {}
	class WrongPassword extends Error {}
	const locked = () => new Locked(t('locked'));

	function empty() {
		return {encrypted: false, folders: [], items: []};
	}

	// The vault's own reads and writes give up after five minutes, so a save Peergos never answers doesn't hold the
	// editor for good; a save also waits behind this device's other writes, such as a large attachment going up, so the
	// limit is generous. An attachment gets as long again for every 64 KB/s of its size on top: slow, but never for good.
	const PATIENCE = 5 * 60000;

	function patienceFor(size) {
		return PATIENCE + Math.ceil((size || 0) / 64);
	}

	class NoAnswer extends Error {}
	// this Peergos doesn't refuse a write over another device's save (conditional)
	class TooOld extends Error {}

	// The browser says when it has no network. Peergos' client then keeps trying, so a write is refused at once, as
	// familiar apps refuse it, and anything still waiting when the network goes is given up. Reads of the vault aren't
	// refused: the Peergos Android app serves them from its own copy. An attachment isn't sent for offline at all.
	function offline() {
		return navigator.onLine === false;
	}

	// a request given up after the patience given, or at once when the network goes. One for a file isn't even made
	// while the network is gone: Peergos would keep trying it.
	async function within(request, patience = PATIENCE, file = false) {
		if (file && offline())
			throw new NoAnswer(t('offline'));
		// AbortSignal.timeout would do this, but Safari has it only from 16 and Chrome from 103
		let stop = new AbortController();
		let timer = setTimeout(() => stop.abort(), patience);
		let gone = () => stop.abort();
		addEventListener('offline', gone);
		try {
			return await request(stop.signal);
		} catch (e) {
			if (e.name == 'TimeoutError' || e.name == 'AbortError')
				throw new NoAnswer(t(offline() ? 'offline' : 'noAnswer'));
			throw e;
		} finally {
			clearTimeout(timer);
			removeEventListener('offline', gone);
		}
	}

	async function expect(response, ...statuses) {
		if (! statuses.includes(response.status))
			throw new Error(t('serverAnswered', response.status));
		return response;
	}

	// Only "not found" means there is no vault yet, and only before this session has seen one with items in it and
	// when the data folder doesn't list it either: the next save would write an empty vault over one that is there.
	// Any other failure stops here, so a vault that could not be read is never replaced by an empty one. A read made
	// while a save is being written can find the file part-written, cut short or padded to its old length: it is read
	// once more, a moment later, before it is called unreadable.
	async function read(again) {
		let r = await within(signal => fetch(DATA + FILE, {signal}));
		if (r.status == 404 && ! seenItems && ! await listed())
			return empty();
		await expect(r, 200);
		let tag = r.headers.get('ETag');
		let text = new TextDecoder().decode(await r.arrayBuffer());
		let d, lock = null, wrongKey = false, plain = false;
		try {
			d = JSON.parse(text);
			if (Lock.isLocked(d)) {
				lastHeader = Lock.headerOf(d);
				sealed = true;
				// one in use unencrypted until now: the password was turned on from another device
				if (key == null)
					throw doc != null ? new Locked(t('lockOnElsewhere')) : locked();
				let inside = await Lock.openVault(key, d);
				wrongKey = inside == null;
				if (wrongKey)
					throw new SyntaxError();
				inside = JSON.parse(inside);
				if (inside == null || inside.state == null || ! Array.isArray(inside.state.files))
					throw new SyntaxError();
				lock = {header: lastHeader, key, state: inside.state};
				d = inside.vault;
			} else {
				plain = true;
			}
		} catch (e) {
			if (e instanceof Locked)
				throw e;
			if (! again) {
				await new Promise(resolve => setTimeout(resolve, 1500));
				// as change() does after its own wait: the network may have gone meanwhile
				if (offline())
					throw new NoAnswer(t('offline'));
				return read(true);
			}
			// read twice, the key held doesn't open it: the password was turned off and on again on another device
			if (wrongKey) {
				key = null;
				known = [];
				throw new Locked(t('lockOnElsewhere'));
			}
			throw new Error(t('vaultUnreadable'));
		}
		if (d == null || typeof d != 'object' || ! Array.isArray(d.items))
			throw new Error(t('vaultUnreadable'));
		if (plain) {
			sealed = false;
			key = null;
		}
		if (! Array.isArray(d.folders))
			d.folders = [];
		if (d.items.length > 0)
			seenItems = true;
		if (tag)
			tags.set(d, tag);
		if (lock) {
			sealing.set(d, lock);
			known = [...lock.state.files];
		} else if (known.length > 0) {
			await heal(d);
		}
		return d;
	}

	// the ETag each vault read came with: the version a write made from it may replace
	const tags = new WeakMap();
	// of each vault read from a locked file, its header and key, what a write made from it is locked with, and its state
	// {off, files}: off once the password is being turned off; files, the copy each attachment is in, {itemId, id, name,
	// key}, with plain: true until its unencrypted file is known to be deleted
	const sealing = new WeakMap();
	class Changed extends Error {}
	// whether this Peergos has refused a write over a version that is no longer the file's (412): one that doesn't know
	// If-Match sends ETags too, and writes whatever If-Match says
	let refuses = false;

	// A vault with a master password is written only by a Peergos that refuses a write over a version that is no longer
	// the file's: one from before If-Match would write over another device's save, and with it the keys of the
	// attachments that save encrypted. A write made only over a version of a file that isn't there tells which it is.
	async function conditional() {
		if (refuses)
			return;
		let check = DATA + 'if-match-check';
		let r = await within(signal => fetch(check, {method: 'PUT', body: new Uint8Array(0), headers: {'If-Match': '"none"'},
			signal}), PATIENCE, true);
		if (r.status == 200 || r.status == 201) {
			await remove(check).catch(() => {});
			throw new TooOld(t('peergosTooOld'));
		}
		await expect(r, 412);
		refuses = true;
	}

	// whether the data folder's listing, or that of a folder in it, has the file in it; a folder that isn't there yet has
	// nothing in it
	async function listed(folder = '', name = FILE) {
		let r = await within(signal => fetch(DATA + folder, {signal}));
		if (r.status == 404)
			return false;
		await expect(r, 200);
		let list = JSON.parse(new TextDecoder().decode(await r.arrayBuffer()));
		return (list.files || []).some(f => (typeof f == 'string' ? f : f.name) == name);
	}

	// Written only over the version it was read from (If-Match): 412 when another device saved since. A Peergos that
	// doesn't know If-Match writes it as before.
	async function write(d) {
		let tag = tags.get(d);
		let lock = sealing.get(d);
		// a locked vault written, or one read locked written plain (turned off)
		if (lock || sealed)
			await conditional();
		// an attachment deleted from the vault takes its copy's key with it
		if (lock)
			lock.state.files = lock.state.files.filter(e => listedIn(d, e));
		let body = lock ? await Lock.lockVault(lock.key, lock.header, d, lock.state) : d;
		let r = await within(signal => fetch(DATA + FILE, {method: 'PUT', body: new TextEncoder().encode(JSON.stringify(body)),
			headers: tag ? {'If-Match': tag} : {}, signal}));
		if (r.status == 412) {
			refuses = true;
			throw new Changed();
		}
		await expect(r, 200, 201);
	}

	// a load waits for any change under way, so it never shows the vault from before that change. One asked for only
	// while online isn't made if the network has gone meanwhile: in a browser Peergos wouldn't answer it, and the
	// changes after it would wait
	function load(onlineOnly) {
		let result = queue.then(() => {
			if (onlineOnly && offline())
				throw new NoAnswer(t('offline'));
			return read();
		}).then(d => {
			doc = d;
			return d;
		});
		queue = result.catch(() => {});
		return result;
	}

	// A change is a function applied to a fresh copy of the vault: before each save the file is read again and only
	// this change goes onto it, so what another device saved meanwhile is kept. Changes run one at a time. The save
	// is written only over the version read (If-Match), so one another device makes in the moment between this read
	// and write isn't lost: the change is made again on what is read then. Peergos' client sees another device's save
	// only some seconds later, so the reads after a refusal wait a little longer each time. (On a Peergos without
	// If-Match a save in that moment is lost.) A write Peergos refuses outright is tried once more, the same way.
	function change(apply) {
		let result = queue.then(async () => {
			for (let attempt = 1, changed = 0; ; attempt++) {
				// the retry too: the network may have gone while it waited
				if (offline())
					throw new NoAnswer(t('offline'));
				let fresh = await read();
				let out = await apply(fresh);
				let tidy = await settle(fresh);
				try {
					await write(fresh);
				} catch (e) {
					if (e instanceof Changed) {
						// 1, 2, 4, 8, 8 s: some 23 s, enough for the client to see the other save; refused every time, it
						// is said as it is: another device kept saving
						if (++changed > 5)
							throw new Error(t('savingElsewhere'));
						await new Promise(resolve => setTimeout(resolve, Math.min(1000 * 2 ** (changed - 1), 8000)));
						attempt--;
						continue;
					}
					// a write Peergos refused is tried again, however long the refusal took: on a slow uplink one
					// refused for a save from another device comes only after the upload; one it never answered isn't
					// waited for twice. That one may still be made: it says the version it was sent over (unlisted)
					if (e instanceof NoAnswer)
						e.sentOver = tags.get(fresh) || null;
					if (attempt > 1 || e instanceof NoAnswer || e instanceof TooOld)
						throw e;
					await new Promise(resolve => setTimeout(resolve, 8000));
					continue;
				}
				// it is a version of its own now, whose tag isn't known until it is read
				tags.delete(fresh);
				let lock = sealing.get(fresh);
				sealed = lock != null;
				if (lock) {
					lastHeader = lock.header;
					known = [...lock.state.files];
				}
				doc = fresh;
				key = lock ? lock.key : null;
				await tidy();
				if (lock && ! lock.state.off && attachmentsOf(fresh).some(f => putPlain.has(keyOf(f)) && entryIn(fresh, f) == null)) {
					putPlain.clear();
					finishLocking().catch(() => {});
				}
				return out;
			}
		});
		queue = result.catch(() => {});
		return result;
	}

	// ------------------------------------------------------------ attachments

	function attachmentPath(itemId, attachmentId) {
		return DATA + 'attachments/' + encodeURIComponent(itemId) + '/' + encodeURIComponent(attachmentId);
	}

	// an attachment's encrypted copy of this name; with none, the folder of all of them
	function sealedPath(itemId, attachmentId, name) {
		return DATA + 'sealed/' + encodeURIComponent(itemId) + '/' + encodeURIComponent(attachmentId) + (name ? '/' + name : '');
	}

	// the file as stored, or null if it isn't there
	async function readStored(path, size) {
		return within(async signal => {
			let r = await expect(await fetch(path, {signal}), 200, 404);
			return r.status == 404 ? null : new Uint8Array(await r.arrayBuffer());
		}, patienceFor(size), true);
	}

	// bytes: a Uint8Array or a Blob
	async function writeStored(path, bytes) {
		await within(async signal => expect(await fetch(path, {method: 'PUT', body: bytes, signal}), 200, 201),
			patienceFor(bytes.size ?? bytes.length), true);
	}

	// already gone is as good as deleted
	async function remove(path) {
		await within(async signal => {
			let r = await fetch(path, {method: 'DELETE', signal});
			if (r.status != 404)
				await expect(r, 200, 204);
		}, PATIENCE, true);
	}

	const keyOf = f => JSON.stringify([f.itemId, f.id]);
	const same = (a, b) => a.itemId === b.itemId && a.id === b.id;

	function attachmentsOf(d) {
		return d.items.flatMap(i => (i.attachments || []).map(a => ({itemId: i.id, id: a.id, size: a.size})));
	}

	function listedIn(d, f) {
		return d.items.some(i => i.id === f.itemId && (i.attachments || []).some(a => a.id === f.id));
	}

	function sizeIn(d, f) {
		let a = attachmentsOf(d).find(a => same(a, f));
		return a && a.size;
	}

	// the encrypted copy the vault d says the attachment f is in, if any
	function entryIn(d, f) {
		let lock = d && sealing.get(d);
		return lock ? lock.state.files.find(e => same(e, f)) : undefined;
	}

	// a name no copy has had: a copy is never written over
	function newName() {
		return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
	}

	// size: what the file is listed as, for how long to wait for it. With a master password the vault says which
	// encrypted copy it is in, opened with that copy's key; one it says nothing about is as it was put up, before the
	// password was turned on or while it is being turned off. Not found, it was moved meanwhile by another device: the
	// vault as it is now says where to.
	async function readAttachment(itemId, attachmentId, size) {
		let f = {itemId, id: attachmentId};
		for (let d = doc, again = false; ; again = true) {
			if (sealed && key == null)
				throw locked();
			let e = entryIn(d, f);
			let bytes = await readStored(e ? sealedPath(itemId, attachmentId, e.name) : attachmentPath(itemId, attachmentId), size);
			if (bytes != null && e == null)
				return bytes;
			if (bytes != null) {
				let plain = await Lock.openFile(e.key, bytes, itemId, attachmentId);
				if (plain == null)
					throw new Error(t('fileUnreadable'));
				return plain;
			}
			if (again)
				throw new Error(t('serverAnswered', 404));
			d = await load();
		}
	}

	// With a master password, encrypted with a key of its own under a new name: never put up unencrypted beside a locked
	// vault, nor written over a copy in use. The save that lists it puts it in the vault's state (settle).
	async function writeAttachment(itemId, attachmentId, bytes) {
		let lock = doc && sealing.get(doc);
		if (! sealed)
			putPlain.add(keyOf({itemId, id: attachmentId}));
		if (! sealed || (lock && lock.state.off))
			return writeStored(attachmentPath(itemId, attachmentId), bytes);
		if (key == null)
			throw locked();
		// not put up for a save that will be refused
		await conditional();
		// the copies of earlier tries of this save go once a save shows which one is in use (settle)
		let before = pending.get(keyOf({itemId, id: attachmentId}));
		let p = {itemId, id: attachmentId, name: newName(), key: Lock.newFileKey(), bytes,
			before: before ? [{itemId, id: attachmentId, name: before.name}, ...before.before] : []};
		await writeStored(sealedPath(itemId, attachmentId, p.name), await Lock.lockFile(p.key, bytes, itemId, attachmentId));
		pending.set(keyOf(p), p);
	}

	// the copies put up here that no save has listed yet, with their bytes
	const pending = new Map();
	// files put up unencrypted here while the vault was plain: one a save lists once the password is on is encrypted
	// then, not left so until the next unlock
	const putPlain = new Set();

	// Before a save is written: each copy put up here for an attachment it lists goes into the vault's state, or, the
	// vault being plain or turned off, the file goes up unencrypted. Once it is written (tidy), copies not in use go.
	async function settle(fresh) {
		let lock = sealing.get(fresh), done = [], unused = [];
		for (let p of pending.values()) {
			if (! listedIn(fresh, p))
				continue;
			let e = entryIn(fresh, p);
			if (e && e.name === p.name) {
				// a save reported as failed that landed after all
			} else if (lock && ! lock.state.off) {
				if (e == null)
					lock.state.files.push({itemId: p.itemId, id: p.id, name: p.name, key: p.key});
				else
					unused.push(p);
			} else {
				if (! p.written)
					await writeStored(attachmentPath(p.itemId, p.id), p.bytes);
				p.written = true;
				unused.push(p);
			}
			let inUse = (entryIn(fresh, p) || {}).name;
			unused.push(...p.before.filter(b => b.name !== inUse));
			done.push(p);
		}
		return async () => {
			for (let p of done)
				if (pending.get(keyOf(p)) === p)
					pending.delete(keyOf(p));
			for (let p of unused)
				await remove(sealedPath(p.itemId, p.id, p.name)).catch(() => {});
		};
	}

	// Of the files {itemId, id} an edit put up for a save that failed and was given up, those that can be deleted, now
	// that the vault is d: the ones no item of it lists, once no write of that save Peergos didn't answer (unanswered:
	// the versions they were sent over) can still be made. Such a write is made only over the version it was sent over
	// (If-Match), so not once the vault has moved on; one sent without If-Match (null), or to a Peergos not yet seen to
	// refuse one, could be made at any time, and then none can go (null).
	function unlisted(files, unanswered, d) {
		if (unanswered.some(sent => sent == null || ! refuses || sent === tags.get(d)))
			return null;
		return files.filter(f => ! listedIn(d, f));
	}

	// the file and, with a master password, every copy of it
	async function deleteAttachment(itemId, attachmentId) {
		let mine = pending.delete(keyOf({itemId, id: attachmentId}));
		let failed = null;
		await remove(attachmentPath(itemId, attachmentId)).catch(e => failed = e);
		if (sealed || mine)
			await remove(sealedPath(itemId, attachmentId)).catch(e => failed = e);
		if (failed)
			throw failed;
	}

	// The keys of the copies the locked vault read last uses. A version of this app from before master passwords, left
	// open on another device, can write the vault plain over a locked one, and those keys go with it: the attachments the
	// plain vault lists are then put up unencrypted again from the copies.
	let known = [];
	// the copies put up unencrypted here
	const released = new Set();

	async function heal(d) {
		let left = [];
		for (let e of known) {
			if (! listedIn(d, e))
				continue;
			try {
				await release(e, sizeIn(d, e));
				await remove(sealedPath(e.itemId, e.id, e.name)).catch(() => {});
			} catch (err) {
				left.push(e);
			}
		}
		known = left;
	}

	// a copy put up unencrypted where its file is read from without a master password; one that is gone was put up so
	// by the device that deleted it
	async function release(e, size) {
		if (released.has(e.name))
			return;
		let bytes = await readStored(sealedPath(e.itemId, e.id, e.name), size);
		if (bytes != null) {
			let plain = await Lock.openFile(e.key, bytes, e.itemId, e.id);
			if (plain == null)
				throw new Error(t('fileUnreadable'));
			await writeStored(attachmentPath(e.itemId, e.id), plain);
		}
		released.add(e.name);
	}

	// ------------------------------------------------------------ master password

	// Locked until the master password is typed again: the vault key, the vault read with it and its attachments' keys
	// are dropped. The app reloads straight after.
	function lock() {
		key = null;
		doc = null;
		pending.clear();
		putPlain.clear();
		known = [];
	}

	// The vault key the password opens, or null. The vault is read again first: the password may have been changed, or
	// turned off, on another device since it was last read. Offline, the header last read is tried.
	async function keyFor(password) {
		await load().catch(() => {});
		return lastHeader == null ? null : Lock.unlock(lastHeader, password);
	}

	// whether the password opens the vault, which is read with load() then
	async function unlock(password) {
		let opened = await keyFor(password);
		if (! sealed)
			return true;
		if (opened == null)
			return false;
		key = opened;
		return true;
	}

	// whether the password opens the vault in use, as an export asks before it writes the passwords out
	async function check(password) {
		return await keyFor(password) != null;
	}

	// The vault is written locked with a new vault key, then each attachment is encrypted (finishLocking): until then
	// one the vault's state says nothing about is read as it is.
	async function turnOn(password) {
		let made = await Lock.create(password);
		await change(fresh => {
			// encrypted next (finishLocking), with all the vault lists
			for (let f of attachmentsOf(fresh))
				putPlain.delete(keyOf(f));
			sealing.set(fresh, {...made, state: {off: false, files: []}});
		}).catch(async e => {
			// a write Peergos made but answered as failed: the locked vault found when it was tried again is this one
			if (! (e instanceof Locked) || lastHeader == null || lastHeader.salt !== made.header.salt)
				throw e;
			key = made.key;
			await load();
		});
	}

	// Turning the password on ('locking') or off ('unlocking') that didn't finish, to be finished once unlocked, or null
	function unfinished() {
		let lock = key != null && doc != null && sealing.get(doc);
		if (! lock)
			return null;
		if (lock.state.off)
			return 'unlocking';
		return lock.state.files.some(e => e.plain) || attachmentsOf(doc).some(f => entryIn(doc, f) == null) ? 'locking' : null;
	}

	// a few at a time; encrypting, fewer when large: each is kept until its unencrypted file is deleted (retire)
	const BATCH = 8, BATCH_SIZE = 16 * 1024 * 1024;

	// whether the vault in use is locked and its password isn't being turned off
	function encrypting() {
		let lock = doc && sealing.get(doc);
		return lock != null && ! lock.state.off;
	}

	// Whether the attachment's unencrypted file is deleted now: 'deleted' by this page, or 'gone' already. Only while
	// the vault, read again first, still has this copy for it and isn't being turned off: a page left asleep part way (a
	// closed lid) would otherwise, once awake, delete a file another device has put back since. Peergos answers 400 for a
	// file that isn't there, so a failed delete asks the folder's listing.
	async function deleted(f) {
		let now = await load(true);
		let lock = sealing.get(now);
		if (lock == null || lock.state.off || (entryIn(now, f) || {}).name !== f.name)
			return false;
		try {
			await remove(attachmentPath(f.itemId, f.id));
			return 'deleted';
		} catch (e) {
			// offline, the listing wouldn't be answered: the entry stays flagged for a later run
			if (offline())
				throw new NoAnswer(t('offline'));
			return ! await listed('attachments/' + encodeURIComponent(f.itemId) + '/', f.id) && 'gone';
		}
	}

	// The unencrypted file of an attachment the vault has the copy e of is deleted, and its name put in gone. Put to
	// sleep between the read before (deleted) and the delete, a page can still have it land after another device turned
	// the password off and put the file back: the vault is read again once it is answered, and a file no copy holds any
	// more is put back from its bytes (read first if not given).
	async function retire(e, bytes, gone) {
		if (! encrypting())
			return;
		if (bytes == null && (bytes = await readStored(attachmentPath(e.itemId, e.id), sizeIn(doc, e))) == null) {
			gone.push(e.name);
			return;
		}
		let done = await deleted(e);
		if (! done)
			return;
		// not read (a failed read, or locked with another key meanwhile) counts as no copy after this page's own delete:
		// put back, and looked at again by a later run, as the entry stays flagged. One gone already, which another
		// device's run may have deleted and said so, isn't
		let now = await load(true).catch(err => err);
		let lock = ! (now instanceof Error) && sealing.get(now);
		if (lock && ! lock.state.off && entryIn(now, e)) {
			gone.push(e.name);
			return;
		}
		if (now instanceof Error ? done == 'deleted' : listedIn(now, e))
			await putBack(e, bytes);
		if (now instanceof Error)
			throw now;
	}

	// tried again for half a minute: the delete it undoes may have raced another device's write
	async function putBack(e, bytes) {
		for (let wait = 1000; ; wait *= 2) {
			try {
				return await writeStored(attachmentPath(e.itemId, e.id), bytes);
			} catch (err) {
				if (wait > 16000)
					throw err;
				await new Promise(resolve => setTimeout(resolve, wait));
			}
		}
	}

	// the entries whose unencrypted files are deleted (gone: their names), without plain
	function cleared(state, gone) {
		state.files = state.files.map(e => {
			if (! gone.includes(e.name))
				return e;
			let {plain, ...rest} = e;
			return rest;
		});
	}

	// Each attachment the vault lists without an encrypted copy is encrypted, a few at a time, under a new name with a
	// key of its own. The vault, written only over the version read, then takes the copies; only after that is each
	// unencrypted file deleted, which a later write says. Nothing is written over: stopped at any point, every attachment
	// is as it was or has its copy in the vault. A copy the vault doesn't name - turned off on another device meanwhile,
	// or encrypted there first - is deleted again. progress(done, of) is told along the way; once asked() says so (the
	// app is locking), or the password is being turned off here, it stops after the file it is on, with the copies made
	// so far kept. Whether all are encrypted, as far as it knows: not if it stopped, or was turned off meanwhile.
	let finishing = Promise.resolve(), turningOff = false;
	function finishLocking(progress = () => {}, asked = () => false) {
		let stop = () => turningOff || asked();
		let run = finishing.then(async () => {
			// the unencrypted files deleted that the vault doesn't say are yet, and those that weren't there to encrypt
			let gone = [], missing = new Set();
			for (let round = 0; round < 3; round++) {
				let lock = doc && sealing.get(doc);
				if (! lock || lock.state.off)
					return false;
				// no copy is made for a write that will be refused
				await conditional();
				// left by a run that stopped before the vault said they were deleted
				for (let e of lock.state.files) {
					if (stop())
						return false;
					if (e.plain && ! gone.includes(e.name))
						await retire(e, null, gone);
				}
				if (! encrypting())
					return false;
				let todo = attachmentsOf(doc).filter(f => entryIn(doc, f) == null && ! missing.has(keyOf(f)));
				if (todo.length == 0)
					break;
				for (let n = 0; n < todo.length; ) {
					let made = [], held = new Map(), size = 0, failed = null;
					try {
						for (; n < todo.length && made.length < BATCH && size < BATCH_SIZE && ! stop(); n++) {
							let f = todo[n];
							progress(n, todo.length);
							let bytes = await readStored(attachmentPath(f.itemId, f.id), f.size);
							if (bytes == null) {
								missing.add(keyOf(f));
								continue;
							}
							let e = {itemId: f.itemId, id: f.id, name: newName(), key: Lock.newFileKey(), plain: true};
							await writeStored(sealedPath(f.itemId, f.id, e.name), await Lock.lockFile(e.key, bytes, f.itemId, f.id));
							made.push(e);
							held.set(e.name, bytes);
							size += bytes.length;
						}
					} catch (err) {
						// said once the copies made before it are taken, so none is left unused
						failed = err;
					}
					// a save that fails keeps the copies: Peergos can answer it as failed and have made it, which the
					// vault read straight after doesn't show yet
					let taken = made.length == 0 && gone.length == 0 ? [] : await change(fresh => {
						let now = sealing.get(fresh);
						if (now == null || now.state.off)
							return [];
						cleared(now.state, gone);
						// one already in this copy: a write reported as failed that landed after all
						let took = made.filter(e => listedIn(fresh, e) && (entryIn(fresh, e) || e).name === e.name);
						now.state.files.push(...took.filter(e => entryIn(fresh, e) == null));
						return took;
					});
					if (! encrypting()) {
						// not one the vault still names: an earlier try of the save may have landed, answered as failed
						for (let e of made)
							if ((entryIn(doc, e) || {}).name !== e.name)
								await remove(sealedPath(e.itemId, e.id, e.name)).catch(() => {});
						return false;
					}
					gone = [];
					for (let e of made)
						if (! taken.includes(e))
							await remove(sealedPath(e.itemId, e.id, e.name)).catch(() => {});
						else
							await retire(e, held.get(e.name), gone);
					if (failed)
						throw failed;
					if (stop() || ! encrypting())
						return false;
				}
				progress(todo.length, todo.length);
			}
			if (gone.length > 0)
				await change(fresh => {
					let now = sealing.get(fresh);
					if (now)
						cleared(now.state, gone);
				});
			return encrypting();
		});
		finishing = run.catch(() => {});
		return run;
	}

	// The vault says first that the password is being turned off, so no device encrypts anything more. Then, a few at a
	// time, each attachment's copy is put up unencrypted where its file is read from without a master password, taken
	// out of the state and deleted; with none left the vault is written plain. Stopped part way (stop(), as asked() in
	// finishLocking), this is finished at the next unlock, here or on another device. Whether it was finished here.
	async function finishUnlocking(progress = () => {}, stop = () => false) {
		await change(fresh => {
			let lock = sealing.get(fresh);
			if (lock)
				lock.state.off = true;
			if (lock && lock.state.files.length == 0)
				sealing.delete(fresh);
		});
		let done = 0;
		for (let lock; (lock = doc && sealing.get(doc)); ) {
			let batch = [], of = done + lock.state.files.length, size = 0;
			for (let e of lock.state.files.slice(0, BATCH)) {
				if (stop() || size >= BATCH_SIZE)
					break;
				progress(done + batch.length, of);
				await release(e, sizeIn(doc, e));
				batch.push(e);
				size += sizeIn(doc, e) || 0;
			}
			if (stop() && batch.length == 0)
				return false;
			await change(fresh => {
				let now = sealing.get(fresh);
				if (now == null)
					return;
				now.state.files = now.state.files.filter(e => ! batch.some(b => b.name === e.name));
				if (now.state.files.length == 0)
					sealing.delete(fresh);
			});
			for (let e of batch) {
				await remove(sealedPath(e.itemId, e.id, e.name)).catch(() => {});
				// deleted from the vault meanwhile: the file put up for it goes too
				if (! listedIn(doc, e))
					await remove(attachmentPath(e.itemId, e.id)).catch(() => {});
			}
			done += batch.length;
			if (stop())
				return false;
		}
		progress(done, done);
		return true;
	}

	// the password checked on the vault as it is now, once any encrypting of this page's own has stopped
	async function turnOff(password, progress) {
		turningOff = true;
		await finishing.finally(() => turningOff = false);
		await load(true);
		if (! sealed)
			return;
		if (lastHeader == null || await Lock.unlock(lastHeader, password) == null)
			throw new WrongPassword(t('wrongMasterPassword'));
		await finishUnlocking(progress);
	}

	// only the vault key's wrapping is written again, so devices that are unlocked stay unlocked
	async function changePassword(password, newPassword) {
		await change(async fresh => {
			let lock = sealing.get(fresh);
			if (lock == null)
				throw new Error(t('lockOffElsewhere'));
			let header = await Lock.rewrap(lock.header, password, newPassword);
			// tried again, here or from the dialog, after a write Peergos made but answered as failed: the new password
			// opens it already
			if (header == null && await Lock.unlock(lock.header, newPassword) != null)
				return;
			if (header == null)
				throw new WrongPassword(t('wrongMasterPassword'));
			lock.header = header;
		});
	}

	return {load, change, get: () => doc, idle: () => queue, offline, readAttachment, writeAttachment, deleteAttachment, unlisted,
		Locked, WrongPassword, TooOld, isOn: () => sealed, isUnlocked: () => key != null, lock, unlock, check, turnOn,
		unfinished, finishLocking, finishUnlocking, turnOff, changePassword};
})();
