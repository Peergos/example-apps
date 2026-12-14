// Plain Notes: plain text notes, each a .txt file in a folder of the user's Drive or in a folder inside it.
//
// The folder comes from Peergos' folder picker: the app asks for write access to be remembered, and from then
// on reaches the folder only through the grant id the picker handed back (/peergos-api/v0/folder/<id>/...).
// A note's title is its file name without ".txt", and the folders inside are the sidebar's tree. Saving is by hand.
'use strict';

const API = '/peergos-api/v0';
const EXT = '.txt';
const UNTITLED = t('untitled');
// a file bigger than this is listed and opens, but its text is not read just to search it
const SEARCH_LIMIT = 1024 * 1024;
// the folders inside are listed in the background, a few at a time, up to this many; one further in is listed when it
// is opened, and what is in it is searched from then on
const FOLDER_LIMIT = 500;
const AT_ONCE = 4;
const KEYS = {grant: 'plainnotes.grant', wrap: 'plainnotes.wrap', draft: 'plainnotes.draft', layout: 'plainnotes.layout'};
const params = new URL(window.location.href).searchParams;
// dates follow the language Peergos is in; one the browser doesn't know falls back to its own
const locale = (() => {
	try {
		return Intl.DateTimeFormat.supportedLocalesOf([params.get('lang')]).length > 0 ? params.get('lang') : undefined;
	} catch (e) {
		return undefined;
	}
})();
const collator = new Intl.Collator(locale, {sensitivity: 'base', numeric: true});

const $ = id => document.getElementById(id);

const ICONS = {
	tick: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
	folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
	chevR: '<path d="M9 6l6 6-6 6"/>',
	warn: '<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2h.01"/>',
	plus: '<path d="M12 5v14M5 12h14"/>',
};

let grant = null;       // {grantId, write, path}
let rich = null;        // the listing gives times and sizes, and the folder API renames and moves; null until seen
let folders = new Map();  // by path in the grant, '' for its own: {subs: paths of the folders in it, listed, loading}
let notes = [];         // in every folder listed; a note's dir is the path of the folder it is in, its landing the path
                        // of the file a save or move under way is giving it
let here = '';          // the folder the list shows
let current = null;
let busy = false;       // a save, delete or move under way
let shown = {note: null, loaded: false};  // the note whose text the fields hold, and whether it had been read
let draftTimer = null;
let session = 0;        // counts the folders used, so what was under way for one stops once another is
let openFolders = new Set();  // the folders open in the tree: for as long as the app is open
let writes = 0;         // counts the changes made to the folder, so a listing that crossed one is taken again

class UserError extends Error {}

// ------------------------------------------------------------------ storage, per device

function stored(key) {
	try { return localStorage.getItem(key); } catch (e) { return null; }
}
function store(key, value) {
	try {
		if (value == null)
			localStorage.removeItem(key);
		else
			localStorage.setItem(key, value);
	} catch (e) {}
}

// How the app is laid out on this device: the list's order, and the sidebar's width and whether it is folded. Nothing
// about what is in the folder.
const Layout = (() => {
	let kept = {};
	try {
		let read = JSON.parse(stored(KEYS.layout));
		if (read != null && typeof read == 'object' && ! Array.isArray(read))
			kept = read;
	} catch (e) {}
	return {
		// one kept that isn't of the kind asked for, garbled say, is as none
		get: (key, otherwise) => {
			let v = kept[key];
			return v !== undefined && typeof v == typeof otherwise ? v : otherwise;
		},
		set: (key, value) => {
			kept[key] = value;
			store(KEYS.layout, JSON.stringify(kept));
		},
	};
})();

// ------------------------------------------------------------------ paths in the folder

function join(dir, name) {
	return dir ? dir + '/' + name : name;
}

function parentOf(path) {
	let cut = path.lastIndexOf('/');
	return cut < 0 ? '' : path.substring(0, cut);
}

function baseOf(path) {
	return path.substring(path.lastIndexOf('/') + 1);
}

function fileOf(n) {
	return join(n.dir, n.name);
}

// what a folder is known by: its name, and the folder Peergos gave the app by its own
function folderLabel(dir) {
	return dir ? baseOf(dir) : baseOf(grant.path) || grant.path;
}

// and where it is in the Drive, as Peergos shows a path
function drivePath(dir) {
	return dir ? grant.path + '/' + dir : grant.path;
}

// ------------------------------------------------------------------ the folder API

// each part of the path on its own, so a name with a % or ? in it reaches that name
function inFolder(path, g) {
	return API + '/folder/' + (g || grant).grantId + '/' + (path ? path.split('/').map(encodeURIComponent).join('/') : '');
}

async function expect(response, ...statuses) {
	if (! statuses.includes(response.status))
		throw new Error(t('serverAnswered', response.status));
	return response;
}

async function listFolder(dir, g) {
	let r = await fetch(inFolder(dir, g) + '?details=true');
	if (! r.ok)
		throw new Error(t('serverAnswered', r.status));
	let listing = await r.json();
	let entries = listing.files.concat(listing.subFolders);
	// a server from before the details gives bare names, and has no rename or move either
	if (entries.length > 0)
		rich = typeof entries[0] == 'object';
	let named = e => typeof e == 'object' ? e : {name: e};
	return {
		// a name with a dot first, or a backslash, is one the folder API doesn't reach: hidden, as such a folder is
		files: listing.files.map(named).filter(f => f.name.length > EXT.length && f.name.toLowerCase().endsWith(EXT)
			&& ! f.name.startsWith('.') && ! f.name.includes('\\')),
		subs: listing.subFolders.map(named).filter(f => ! f.name.startsWith('.') && ! f.name.includes('\\')),
	};
}

async function exists(path, g) {
	let r = await fetch(inFolder(path, g), {method: 'HEAD'});
	if (r.status == 404)
		return false;
	await expect(r, 200);
	return true;
}

async function readFile(path, g) {
	return (await expect(await fetch(inFolder(path, g)), 200)).text();
}

// a file's bytes as they are, for a copy: read as text, a byte that isn't UTF-8 would be changed
async function readBytes(path, g) {
	return (await expect(await fetch(inFolder(path, g)), 200)).blob();
}

async function change(url, init, ...statuses) {
	try {
		return await expect(await fetch(url, init), ...statuses);
	} finally {
		writes++;
	}
}

async function writeFile(path, body, g) {
	await change(inFolder(path, g), {method: 'PUT', body: body}, 200, 201);
}

async function deleteFile(path, g) {
	await change(inFolder(path, g), {method: 'DELETE'}, 204);
}

// a real rename keeps the file, and with it whatever it is shared with
async function renameFile(path, newName, g) {
	await change(inFolder(path, g) + '?action=rename', {method: 'POST', body: newName}, 201);
}

// Peergos asks the user, as Drive does, whether people keep access to a moved file that is shared
async function moveFile(path, from, to, toDir) {
	await change(inFolder(path, from) + '?action=move', {method: 'POST', body: to.grantId + '/' + toDir}, 201);
}

async function makeFolder(path) {
	await change(inFolder(path) + '?type=directory', {method: 'POST'}, 201);
}

// ------------------------------------------------------------------ notes

function titleOf(name) {
	return name.substring(0, name.length - EXT.length);
}

function listedNote(file, dir) {
	let title = titleOf(file.name);
	return {dir: dir, name: file.name, savedTitle: title, title: title, savedBody: '', body: '', raw: null, eol: '\n',
		loaded: false, loading: null, modified: file.modified ? new Date(file.modified) : null, stamp: file.modified || null,
		size: file.size, landing: null};
}

function newNote(dir, title) {
	return {dir: dir, name: null, savedTitle: '', title: title || '', savedBody: '', body: '', raw: '', eol: '\n',
		loaded: true, loading: null, modified: null, stamp: null, size: 0, landing: null};
}

function isDirty(n) {
	if (n.name == null)
		return n.title.trim() != '' || n.body != '';
	return n.loaded && (n.title != n.savedTitle || n.body != n.savedBody);
}

function readOnly() {
	return grant != null && ! grant.write;
}

// the file names of the notes in a folder, but one
function takenIn(dir, except) {
	return new Set(notes.filter(m => m != except && m.dir == dir && m.name != null).map(m => m.name.toLowerCase()));
}

// a note left without a title is still saved, under the first of these no other note in its folder has
function titleToSave(n, typed) {
	let title = typed.trim();
	if (title)
		return title;
	return freeTitle(UNTITLED, takenIn(n.dir, n));
}

function titleProblem(n) {
	let title = n.title.trim();
	if (! title)
		return null;
	if (/[\/\\]/.test(title))
		return t('titleSlash');
	if (title.startsWith('.'))
		return t('titleDot');
	if (takenIn(n.dir, n).has((title + EXT).toLowerCase()))
		return t('titleTaken');
	return null;
}

// the first "title (n)" not taken: a note never replaces another, it is kept beside it
function freeTitle(title, taken) {
	if (! taken.has((title + EXT).toLowerCase()))
		return title;
	let n = 2;
	while (taken.has((title + ' (' + n + ')' + EXT).toLowerCase()))
		n++;
	return title + ' (' + n + ')';
}

// What Windows can't have in a file or folder name - nor Android, on a memory card - so Peergos' folder sync leaves
// it out there. A note is saved under it all the same: it is a warning, with a name that would do.
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function syncProblem(name, folder) {
	let chars = [...new Set(name.match(/[<>:"|?*]/g) || [])];
	if (chars.length > 0)
		return {chars: chars};
	if (RESERVED.test(name.split('.')[0].trim()) || folder && /[. ]$/.test(name))
		return {chars: []};
	return null;
}

// "Meeting: Q1" as "Meeting – Q1", "10:30" as "10.30", and "CON" as "CON (1)"
function syncSafe(name) {
	let fixed = name.replace(/(\d)\s*:\s*(\d)/g, '$1.$2').replace(/^[\s:]+|[\s:]+$/g, '').replace(/\s*:\s*/g, ' – ')
		.replace(/[?*]/g, '').replace(/"/g, '\'').replace(/[<>|]/g, '-').replace(/\s+/g, ' ').trim();
	let dot = fixed.indexOf('.');
	let head = dot < 0 ? fixed : fixed.substring(0, dot);
	if (RESERVED.test(head.trim()))
		fixed = head + ' (1)' + (dot < 0 ? '' : fixed.substring(dot));
	return fixed || UNTITLED;
}

function syncText(problem, folder) {
	if (problem.chars.length == 0)
		return [t(folder ? 'folderSyncName' : 'syncWarnName')];
	return richText(folder ? 'folderSyncChars' : 'syncWarnChars', problem.chars.join(' '));
}

function sortNotes() {
	let byName = (a, b) => collator.compare(a.savedTitle, b.savedTitle);
	let changed = rich !== false && Layout.get('sort', 'changed') == 'changed';
	let unsaved = notes.filter(n => n.name == null);
	let saved = notes.filter(n => n.name != null);
	saved.sort(changed ? (a, b) => (b.modified || 0) - (a.modified || 0) || byName(a, b) : byName);
	notes = unsaved.concat(saved);
}

// Reads a note's text, once however many ask. The file keeps its own line ends: a textarea turns \r\n into
// \n, so what is saved puts them back, and a note written on Windows stays as it was.
function loadBody(n) {
	if (n.loaded || n.name == null)
		return Promise.resolve();
	if (n.loading == null) {
		n.loading = readFile(fileOf(n)).then(raw => {
			n.raw = raw;
			n.eol = raw.includes('\r\n') ? '\r\n' : '\n';
			n.savedBody = raw.replace(/\r\n/g, '\n');
			n.body = n.savedBody;
			n.loaded = true;
		}).finally(() => n.loading = null);
	}
	return n.loading;
}

// The text of each note small enough, in the background and a few at a time, so a search finds what is in them and
// the list shows how each begins: the folder in sight first. Asked again while under way, it goes round once more.
let reading = null;
function readInBackground() {
	if (reading != null) {
		reading.again = true;
		return;
	}
	let run = reading = {again: true};
	(async () => {
		while (run.again) {
			run.again = false;
			let at = session;
			let todo = notes.filter(n => ! n.loaded && n.name != null && ! (n.size != null && n.size > SEARCH_LIMIT))
				.sort((a, b) => (b.dir == here) - (a.dir == here));
			for (let i = 0; i < todo.length && at == session; i += AT_ONCE) {
				await Promise.all(todo.slice(i, i + AT_ONCE).map(n => loadBody(n).catch(() => {})));
				renderListSoon();
			}
		}
		reading = null;
	})();
}

// ------------------------------------------------------------------ folders

function folderOf(path) {
	let f = folders.get(path);
	if (f == null) {
		f = {subs: [], listed: false, loading: null};
		folders.set(path, f);
	}
	return f;
}

function foldersHome() {
	return folders.has('') && folders.get('').subs.length > 0;
}

// Lists a folder: its notes, read again when next opened if changed elsewhere, and the folders in it. One gone is
// dropped, and what was in it, but not a note with edits, which a save puts back.
async function loadFolder(dir) {
	let at = session, mark = writes;
	let listed = await listFolder(dir);
	// a change made meanwhile may be in it or not: it is taken again, once
	if (writes != mark && at == session && folders.has(dir))
		listed = await listFolder(dir);
	// gone while it was listed - the folder it is in was listed after it - or another folder is used now
	if (at != session || ! folders.has(dir))
		return;
	let byName = new Map(notes.filter(n => n.dir == dir && n.name != null).map(n => [n.name, n]));
	let kept = notes.filter(n => n.dir != dir || n.name == null);
	for (let f of listed.files) {
		let n = byName.get(f.name);
		byName.delete(f.name);
		if (n == null) {
			// the file a save or move under way is giving a note: that note's, which takes the name when it ends
			if (! notes.some(m => m.landing == join(dir, f.name)))
				kept.push(listedNote(f, dir));
			continue;
		}
		// changed elsewhere since it was read: read it again, unless it is being edited. One just saved here has no time
		// from the server yet, and takes this one
		if (! isDirty(n) && f.modified && n.stamp != null && f.modified != n.stamp) {
			n.loaded = false;
			n.raw = null;
		}
		n.stamp = f.modified || null;
		n.modified = f.modified ? new Date(f.modified) : n.modified;
		n.size = f.size;
		kept.push(n);
	}
	for (let n of byName.values())
		if (isDirty(n) || n.landing != null)
			kept.push(n);
	let folder = folders.get(dir);
	let subs = listed.subs.map(s => join(dir, s.name)).sort((a, b) => collator.compare(baseOf(a), baseOf(b)));
	for (let gone of folder.subs.filter(s => ! subs.includes(s)))
		for (let key of [...folders.keys()])
			if (key == gone || key.startsWith(gone + '/'))
				folders.delete(key);
	folder.subs = subs;
	subs.forEach(folderOf);
	folder.listed = true;
	notes = kept.filter(n => folders.has(n.dir) || isDirty(n) || n.landing != null);
	if (current != null && ! notes.includes(current))
		current = null;
	while (! folders.has(here))
		here = parentOf(here);
	sortNotes();
	// the note open, changed elsewhere, is read again and shown
	if (current != null && ! current.loaded && current.name != null) {
		let open = current;
		loadBody(open).then(() => render(), () => {
			if (current == open)
				notice(t('couldNotRead', open.savedTitle));
		});
	}
}

// listed if it hasn't been; one not known, or gone, isn't
function listOnce(path) {
	let f = folders.get(path);
	if (f == null || f.listed)
		return Promise.resolve();
	if (f.loading == null)
		f.loading = loadFolder(path).finally(() => f.loading = null);
	return f.loading;
}

// listed again, as a folder is when it is opened or changed
function listAgain(path) {
	return folders.has(path) ? loadFolder(path) : Promise.resolve();
}

// the folders inside, breadth first, a few at a time
async function walkFolders() {
	let at = session;
	let queue = folders.get('').subs.slice(), count = 1;
	while (queue.length > 0 && count < FOLDER_LIMIT && at == session) {
		let batch = queue.splice(0, Math.min(AT_ONCE, FOLDER_LIMIT - count));
		count += batch.length;
		await Promise.all(batch.map(path => listOnce(path).catch(() => {})));
		if (at != session)
			return;
		for (let path of batch)
			if (folders.has(path))
				queue.push(...folders.get(path).subs);
		renderListSoon();
		readInBackground();
	}
}

// a folder, and those it is in, listed as far as they are still there
async function reach(dir) {
	let at = '';
	for (let part of dir ? dir.split('/') : []) {
		try {
			await listOnce(at);
		} catch (e) {
			return false;
		}
		if (! folders.has(at) || ! folders.get(at).subs.includes(join(at, part)))
			return false;
		at = join(at, part);
	}
	try {
		await listOnce(at);
	} catch (e) {
		return false;
	}
	return folders.has(at);
}

async function openFolder(path) {
	if (! folders.has(path))
		return;
	here = path;
	for (let up = path; up; up = parentOf(up))
		openFolders.add(parentOf(up));
	$('search').value = '';
	if (phone.matches) {
		setView('list');
		stepTo('list');
	}
	render();
	try {
		await listAgain(path);
	} catch (e) {
		notice(t('couldNotReadFolder', drivePath(path)));
		// gone, perhaps: the folder it is in says
		try {
			await listAgain(parentOf(path));
		} catch (e) {}
	}
	render();
	readInBackground();
}

// ------------------------------------------------------------------ the draft kept on this device

// While a note has edits that are not saved, they are kept in this browser too, so closing the app - which
// Peergos does without asking it - loses nothing: they are offered back the next time. A note's name is its path in
// the folder: one in the folder itself has just its file name, which is how a draft kept by 1.0.0 names it too. base
// tells whether the file is still the one the edits began from.
function scheduleDraft() {
	clearTimeout(draftTimer);
	draftTimer = setTimeout(writeDraft, 800);
}

function writeDraft() {
	draftTimer = null;
	if (current != null && isDirty(current))
		store(KEYS.draft, JSON.stringify({grantId: grant.grantId, name: current.name == null ? null : fileOf(current),
			dir: current.dir, title: current.title, body: current.body, base: current.raw == null ? null : fingerprint(current.raw)}));
	else
		store(KEYS.draft, null);
}

// a short fingerprint of a text (FNV-1a), to tell whether a file has changed since
function fingerprint(text) {
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++)
		h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return text.length + ':' + (h >>> 0).toString(36);
}

function clearDraft() {
	clearTimeout(draftTimer);
	draftTimer = null;
	store(KEYS.draft, null);
}

// the app closed or put away with the last keystrokes not yet kept: kept now
function flushDraft() {
	if (draftTimer != null) {
		clearTimeout(draftTimer);
		writeDraft();
	}
}

// The draft kept for this folder, and the folder its note is in, listed: one gone since, and the note with it, gives a
// new note in the folder itself
async function findDraft() {
	let draft = null;
	try { draft = JSON.parse(stored(KEYS.draft)); } catch (e) {}
	if (draft == null || typeof draft != 'object' || draft.grantId != grant.grantId || readOnly())
		return null;
	let file = typeof draft.name == 'string' ? draft.name : null;
	let dir = file != null ? parentOf(file) : typeof draft.dir == 'string' ? draft.dir : '';
	if (! await reach(dir)) {
		dir = '';
		file = null;
	}
	return {draft: draft, dir: dir, file: file};
}

async function offerDraft({draft, dir, file}) {
	let n = file == null ? null : notes.find(m => m.dir == dir && m.name == baseOf(file));
	let title = file == null ? String(draft.title || '').trim() : titleOf(baseOf(file));
	let choice = await ask({
		title: title ? t('restoreTitle', title) : t('restoreTitleNew'),
		body: [p(t('restoreText'))],
		actions: [{key: 'discard', label: t('discard'), cls: 'danger'}, null, {key: 'restore', label: t('restore'), cls: 'primary'}],
		cancel: 'discard'});
	if (choice != 'restore') {
		clearDraft();
		return;
	}
	if (n == null) {
		n = newNote(dir);
		notes.unshift(n);
	} else {
		try {
			await loadBody(n);
		} catch (e) {
			notice(t('couldNotRead', n.savedTitle));
			return;
		}
	}
	// saved elsewhere since the edits began, or (null) a draft of one already found so: a save asks, as it does for a
	// note changed while it is open. A draft kept by 1.0.0 has no base
	if (n.name != null && (draft.base === null || typeof draft.base == 'string' && fingerprint(n.raw) != draft.base))
		n.raw = null;
	n.title = String(draft.title || '');
	n.body = String(draft.body || '');
	here = dir;
	showNote(n);
}

// ------------------------------------------------------------------ actions

function showNote(n) {
	current = n;
	setView('detail');
	stepTo('detail');
	render();
	if (! n.loaded) {
		loadBody(n).then(() => {
			if (current == n)
				render();
		}).catch(() => {
			if (current == n)
				notice(t('couldNotRead', n.savedTitle));
		});
	}
}

// Leaves the open note - asking first when it has edits - then does next. The question says what comes next:
// "Save them before you open “Books”?"
async function leaveCurrent(question, next) {
	if (current != null && isDirty(current)) {
		let choice = await ask({
			title: t('saveChangesTitle', current.name == null ? current.title.trim() || UNTITLED : current.savedTitle),
			body: [p(question)],
			actions: [{key: 'discard', label: t('discard'), cls: 'danger'}, null, {key: 'cancel', label: t('cancel')},
				{key: 'save', label: t('save'), cls: 'primary', disabled: titleProblem(current) != null || readOnly()}],
			cancel: 'cancel'});
		if (choice == 'cancel')
			return;
		if (choice == 'save' && ! await save())
			return;
		if (choice == 'discard')
			discard(current);
	} else if (current != null && current.name == null) {
		discard(current);
	}
	next();
}

function discard(n) {
	clearDraft();
	if (n.name == null) {
		notes = notes.filter(m => m != n);
		if (current == n)
			current = null;
	} else {
		n.title = n.savedTitle;
		n.body = n.savedBody;
	}
}

function openNote(n) {
	if (n == current) {
		setView('detail');
		stepTo('detail');
		render();
		return;
	}
	leaveCurrent(t('saveBeforeOpen', n.savedTitle), () => showNote(n));
}

// a new note in the folder in sight; made from the search, it has what was typed as its title
function startNewNote(title) {
	if (readOnly())
		return;
	leaveCurrent(t('saveBeforeNew'), () => {
		let n = newNote(here, title);
		notes.unshift(n);
		$('search').value = '';
		showNote(n);
		if (title) {
			$('body').focus();
			$('body').setSelectionRange(0, 0);
		} else {
			$('title').focus();
		}
	});
}

function goBack() {
	leaveCurrent(t('saveBeforeBack'), () => {
		setView('list');
		stepBack('notesNote');
		render();
	});
}

async function save() {
	let n = current;
	if (n == null || busy || readOnly() || ! isDirty(n) || titleProblem(n) != null)
		return false;
	busy = true;
	render();
	// what is saved is what the fields hold now: typing goes on while the save is under way, and stays unsaved
	let typed = {title: n.title, body: n.body};
	try {
		let title = titleToSave(n, typed.title);
		let target = title + EXT;
		let text = typed.body.replace(/\n/g, n.eol);
		if (n.name == null) {
			// a PUT replaces what is there, so first make sure nothing is
			if (await exists(join(n.dir, target)))
				throw new UserError(t('alreadyInFolder', target));
			n.landing = join(n.dir, target);
			await writeFile(join(n.dir, target), text);
		} else {
			// saved from somewhere else since it was opened?
			let there = null;
			try {
				there = await readFile(fileOf(n));
			} catch (e) {
				// gone: deleted elsewhere, and this save puts it back
			}
			if (there != null && there != n.raw) {
				let choice = await askConflict(n, typed);
				if (choice == 'cancel')
					return false;
				if (choice == 'both')
					return await saveBeside(n, typed, text);
			}
			let replaced = null;
			if (target != n.name) {
				if (there == null || ! rich) {
					if (await exists(join(n.dir, target)))
						throw new UserError(t('alreadyInFolder', target));
					replaced = there == null ? null : fileOf(n);
					n.landing = join(n.dir, target);
				} else {
					n.landing = join(n.dir, target);
					// the file has its new name now, whatever becomes of the write: a listing or a retry finds it by it
					await renameFile(fileOf(n), target);
					n.name = target;
					n.savedTitle = title;
				}
			}
			await writeFile(join(n.dir, target), text);
			if (replaced != null)
				await deleteFile(replaced);
		}
		// an empty folder can't tell whether the server lists details and renames: the first note saved in it can
		if (rich == null) {
			try {
				await listFolder(n.dir);
			} catch (e) {}
		}
		n.name = target;
		n.savedTitle = title;
		n.raw = text;
		n.savedBody = typed.body;
		n.loaded = true;
		n.modified = new Date();
		n.stamp = null;
		n.size = new TextEncoder().encode(text).length;
		afterSave(n, typed);
		return true;
	} catch (e) {
		notice(e instanceof UserError ? e.message : t('couldNotSave', e.message));
		// a listing made meanwhile left out the file it was to have, which may be another's: listed again
		if (n.landing != null)
			listAgain(parentOf(n.landing)).then(() => render(), () => {});
		return false;
	} finally {
		n.landing = null;
		busy = false;
		sortNotes();
		render();
	}
}

function askConflict(n, typed) {
	let beside = freeTitle(titleToSave(n, typed.title), takenIn(n.dir));
	return ask({
		title: t('conflictTitle', n.savedTitle),
		body: [p(t('conflictText')), p(richText('conflictChoice', beside))],
		actions: [{key: 'cancel', label: t('cancel'), cls: 'quiet'}, null, {key: 'replace', label: t('replace')},
			{key: 'both', label: t('keepBoth'), cls: 'primary'}],
		cancel: 'cancel'});
}

// keep both: this version goes beside the other, which is read again when opened
async function saveBeside(n, typed, text) {
	// a PUT replaces what is there, and the other device may have made a note of the name since the folder was listed
	let taken = takenIn(n.dir), title;
	while (await exists(join(n.dir, (title = freeTitle(titleToSave(n, typed.title), taken)) + EXT)))
		taken.add((title + EXT).toLowerCase());
	n.landing = join(n.dir, title + EXT);
	await writeFile(join(n.dir, title + EXT), text);
	let theirs = listedNote({name: n.name, modified: new Date().toISOString(), size: null}, n.dir);
	notes.push(theirs);
	n.name = title + EXT;
	n.savedTitle = title;
	n.raw = text;
	n.savedBody = typed.body;
	n.modified = new Date();
	n.stamp = null;
	n.size = new TextEncoder().encode(text).length;
	afterSave(n, typed);
	return true;
}

// After a save: the title takes the name it was saved under, unless it was typed in meanwhile, and the draft is
// kept for whatever was typed while the save was under way.
function afterSave(n, typed) {
	if (n.title == typed.title) {
		n.title = n.savedTitle;
		if (current == n)
			$('title').value = n.title;
	}
	if (isDirty(n))
		scheduleDraft();
	else
		clearDraft();
}

async function askDelete(n) {
	if (readOnly() || busy)
		return;
	if (n.name == null && ! isDirty(n)) {
		discard(n);
		setView('list');
		stepBack('notesNote');
		render();
		return;
	}
	let unsaved = n.name == null;
	let title = unsaved ? n.title.trim() || UNTITLED : n.savedTitle;
	let choice = await ask({
		title: unsaved ? t('discardTitle', title) : t('deleteTitle', title),
		body: [p(unsaved ? t('discardText') : t('deleteText', n.name, drivePath(n.dir)))],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'delete', label: unsaved ? t('discard') : t('delete'), cls: 'danger-outline'}],
		cancel: 'cancel'});
	if (choice != 'delete')
		return;
	if (! unsaved) {
		busy = true;
		render();
		try {
			await deleteFile(fileOf(n));
		} catch (e) {
			notice(t('couldNotDelete', title, e.message));
			return;
		} finally {
			busy = false;
			render();
		}
	}
	if (n == current)
		clearDraft();
	notes = notes.filter(m => m != n);
	if (current == n) {
		current = null;
		setView('list');
		stepBack('notesNote');
	}
	render();
}

// The name a note moves under: its own, or the first "title (n)" free in the folder it goes to - and in the one it is
// in, where it is renamed before it moves.
function moveName(n, to) {
	return freeTitle(n.savedTitle, new Set([...takenIn(to), ...takenIn(n.dir, n)])) + EXT;
}

// a note's file under a new name: the title shown follows, unless it is being typed in
function takeName(n, name) {
	let title = titleOf(name);
	if (n.title == n.savedTitle) {
		n.title = title;
		if (current == n)
			$('title').value = title;
	}
	n.name = name;
	n.savedTitle = title;
	n.stamp = null;
}

// A saved note into another folder of the tree, as "title (2)" there if its title is taken. Only with its edits saved:
// what moves is the file, and the file doesn't have them.
async function askMove(n) {
	if (n == null || readOnly() || busy || n.name == null || ! n.loaded || isDirty(n))
		return;
	let paths = [];
	let walk = path => {
		paths.push(path);
		(folders.get(path) || {subs: []}).subs.forEach(walk);
	};
	walk('');
	let to = null;
	let renamed = el('p', {class: 'note', hidden: true});
	let choices = el('div', {class: 'choices', role: 'radiogroup', 'aria-label': t('folders')}, paths.map((path, i) =>
		el('label', {class: 'choice l' + Math.min(path ? path.split('/').length : 0, 4), title: drivePath(path)}, [
			el('input', {type: 'radio', name: 'moveTo', id: 'moveTo' + i, value: path, disabled: path == n.dir}),
			svg(ICONS.folder), el('span', {class: 'choice-name', text: folderLabel(path)})])));
	let choice = await ask({
		title: t('moveNoteTitle', n.savedTitle),
		body: [choices, renamed],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'move', label: t('move'), cls: 'primary', disabled: true}],
		cancel: 'cancel',
		focus: choices.querySelector('input:not(:disabled)'),
		ready: buttons => choices.addEventListener('change', e => {
			to = e.target.value;
			buttons.move.disabled = false;
			let free = titleOf(moveName(n, to));
			renamed.hidden = free == n.savedTitle;
			renamed.textContent = t('moveRenamed', n.savedTitle, folderLabel(to), free);
		})});
	if (choice != 'move' || to == null || n.name == null || isDirty(n))
		return;
	busy = true;
	render();
	let from = n.dir;
	try {
		// what is in the folder now, so the note goes beside one with its title, never over it
		await listAgain(to);
		let name = moveName(n, to);
		if (rich) {
			// renamed in the folder it is in, then moved: the file itself goes, shares and all. Not moved, it has its own
			// name back
			let own = n.name;
			if (name != own) {
				n.landing = join(from, name);
				await renameFile(fileOf(n), name);
				takeName(n, name);
			}
			n.landing = join(to, name);
			try {
				await moveFile(fileOf(n), grant, grant, to);
			} catch (e) {
				if (n.name != own) {
					n.landing = join(from, own);
					await renameFile(fileOf(n), own).then(() => takeName(n, own), () => {});
				}
				throw e;
			}
		} else {
			// copied, then removed - only once the copy is there, so a failure leaves a duplicate, not a loss
			if (await exists(join(to, name)))
				throw new UserError(t('alreadyInFolder', name));
			n.landing = join(to, name);
			await writeFile(join(to, name), await readBytes(fileOf(n)));
			await deleteFile(fileOf(n));
		}
		n.dir = to;
		n.stamp = null;
		takeName(n, name);
		notice(t('movedTo', n.savedTitle, folderLabel(to)));
	} catch (e) {
		notice(e instanceof UserError ? e.message : t('couldNotMove', n.savedTitle, e.message));
	} finally {
		n.landing = null;
		busy = false;
		// both: a listing made meanwhile left out the file it was to have, or the note, with the folder it left
		for (let dir of [from, to]) {
			try {
				await listAgain(dir);
			} catch (e) {}
		}
		render();
	}
}

async function askNewFolder() {
	if (readOnly() || busy)
		return;
	let parent = here;
	let input = el('input', {type: 'text', id: 'folderName', autocomplete: 'off', spellcheck: 'false', maxlength: '255',
		'aria-label': t('folderName'), placeholder: t('folderName'), 'aria-describedby': 'folderNameHint'});
	let hint = el('p', {class: 'hint', id: 'folderNameHint', 'aria-live': 'polite'});
	let name = '';
	let choice = await ask({
		title: t('newFolderTitle', folderLabel(parent)),
		body: [input, hint],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'create', label: t('create'), cls: 'primary', disabled: true}],
		cancel: 'cancel',
		focus: input,
		ready: (buttons, done) => {
			input.addEventListener('input', () => {
				name = input.value.trim();
				let problem = folderProblem(parent, name);
				let sync = problem == null && name ? syncProblem(name, true) : null;
				buttons.create.disabled = name == '' || problem != null;
				input.classList.toggle('bad', problem != null);
				hint.className = 'hint' + (problem ? ' bad' : sync ? ' warn-text' : '');
				hint.textContent = '';
				if (problem)
					hint.append(problem);
				else if (sync)
					hint.append(...syncText(sync, true));
			});
			input.addEventListener('keydown', e => {
				if (e.key == 'Enter' && ! e.isComposing && ! buttons.create.disabled) {
					e.preventDefault();
					done('create');
				}
			});
		}});
	if (choice != 'create')
		return;
	let path = join(parent, name);
	busy = true;
	render();
	try {
		await makeFolder(path);
		await listAgain(parent);
	} catch (e) {
		notice(t('couldNotMakeFolder', name, e.message));
		return;
	} finally {
		busy = false;
		render();
	}
	await openFolder(path);
}

function folderProblem(parent, name) {
	if (/[\/\\]/.test(name))
		return t('folderSlash');
	if (name.startsWith('.'))
		return t('folderDot');
	let lower = name.toLowerCase();
	if ((folders.get(parent) || {subs: []}).subs.some(s => baseOf(s).toLowerCase() == lower))
		return t('folderTaken');
	return null;
}

// ------------------------------------------------------------------ the folder Peergos gave the app

async function useGrant(g) {
	let at = ++session;
	grant = g;
	store(KEYS.grant, g.grantId);
	notes = [];
	current = null;
	rich = null;
	here = '';
	folders = new Map();
	folderOf('');
	openFolders = new Set(['']);
	try {
		await loadFolder('');
	} catch (e) {
		if (at == session)
			showUnreachable();
		return;
	}
	// found before the folders are shown, so its question comes before anything can be typed
	let draft = await findDraft();
	if (at != session)
		return;
	showApp();
	setView(phone.matches && foldersHome() ? 'side' : 'list');
	render();
	walkFolders();
	readInBackground();
	if (draft != null)
		await offerDraft(draft);
}

async function chooseFolder() {
	let picked = [];
	// without a folder in use, Peergos' picker starts on a new one named for the notes, made only if it is chosen
	let suggest = $('setup').dataset.mode == 'change' ? '' : '&suggest=' + encodeURIComponent(t('notes'));
	try {
		let r = await fetch(API + '/folders/?write=true&persist=true&multiple=false' + suggest);
		if (r.ok)
			picked = await r.json();
	} catch (e) {}
	// closed without choosing
	if (picked.length == 0)
		return;
	// a Peergos from before folder grants answers with paths, and has no way to give the app a folder
	if (typeof picked[0] != 'object') {
		notice(t('tooOld'));
		return;
	}
	let chosen = picked[0];
	let old = grant;
	if (old == null || chosen.grantId == old.grantId) {
		await useGrant(chosen);
		return;
	}
	// what can't be reached can't be moved from, nor is it any use to the app
	if ($('setup').dataset.mode == 'unreachable') {
		await leave(old, chosen);
		return;
	}
	// the notes in the folder itself move; the folders in it stay, with theirs
	let saved = notes.filter(n => n.name != null && n.dir == '');
	if (saved.length == 0 || ! chosen.write) {
		await leave(old, chosen);
		return;
	}
	let there = [];
	try {
		there = (await listFolder('', chosen)).files.map(f => f.name.toLowerCase());
	} catch (e) {
		notice(t('couldNotReadFolder', chosen.path));
		await forget(chosen);
		return;
	}
	let plan = movePlan(saved, there);
	let renamed = saved.filter(n => plan.get(n) != n.name);
	let body = [p(t('moveCount', saved.length, old.path)), p(richText('moveExplain', old.path)),
		p(richText('leaveExplain', chosen.path, old.path))];
	if (foldersHome())
		body.push(p(t('foldersStay', old.path)));
	if (renamed.length > 0) {
		let first = renamed[0];
		let as = titleOf(plan.get(first));
		body.push(p(renamed.length == 1 ? t('moveRenamedOne', first.savedTitle, chosen.path, as)
			: t('moveRenamedMany', renamed.length, chosen.path, as), 'note'));
	}
	let choice = await ask({
		title: t('moveTitle', chosen.path),
		body: body,
		actions: [{key: 'cancel', label: t('cancel'), cls: 'quiet'}, null, {key: 'leave', label: t('leaveThem')},
			{key: 'move', label: t('moveButton', saved.length), cls: 'primary'}],
		cancel: 'cancel'});
	if (choice == 'leave')
		await leave(old, chosen);
	else if (choice == 'move')
		await moveAll(old, chosen, saved, plan);
	else
		await forget(chosen);
}

// The name each note goes under in the folder it moves to: its own, or the first "title (n)" free both there
// and among the notes it moves with - so no note is ever written over another.
function movePlan(saved, there) {
	let plan = new Map();
	let assigned = new Set();
	for (let n of saved) {
		let taken = new Set(there);
		for (let m of saved)
			if (m != n)
				taken.add(m.name.toLowerCase());
		assigned.forEach(a => taken.add(a));
		let name = freeTitle(n.savedTitle, taken) + EXT;
		assigned.add(name.toLowerCase());
		plan.set(n, name);
	}
	return plan;
}

// a folder the app doesn't use: Peergos is told to forget that access
async function forget(g) {
	try {
		await fetch(API + '/grants/' + g.grantId, {method: 'DELETE'});
	} catch (e) {}
}

async function leave(old, chosen) {
	await forget(old);
	await useGrant(chosen);
}

async function moveAll(from, to, saved, plan) {
	busy = true;
	showApp();
	render();
	let moved = 0;
	try {
		for (let n of saved) {
			let name = plan.get(n);
			if (rich) {
				// written to its new name in the folder it is in, then moved: the file itself goes, shares and all
				if (name != n.name)
					await renameFile(n.name, name, from);
				try {
					await moveFile(name, from, to, '');
				} catch (e) {
					if (name != n.name)
						await renameFile(name, n.name, from).catch(() => {});
					throw e;
				}
			} else {
				// copied, then removed - only once the copy is there, so a failure leaves a duplicate, not a loss
				await writeFile(name, await readBytes(n.name, from), to);
				await deleteFile(n.name, from);
			}
			moved++;
		}
	} catch (e) {
		busy = false;
		notice(t('movedSome', saved.length, moved, e.message, from.path));
		await useGrant(from);
		return;
	}
	busy = false;
	await leave(from, to);
}

// ------------------------------------------------------------------ a phone's screens

// On a phone the folders, a folder's notes and a note are screens of their own. The Peergos Android app, like a
// phone's browser, takes its back button to the web view's history, and closes the app when there is none: so each
// screen past the first is a step in that history, and Back goes back a screen, asking first about a note's edits.
// The folders are the first screen when there are any; without, the notes are.
const phone = window.matchMedia('(max-width: 760px)');
// the app's own Back, by its button, takes its step too: the history moving back for it is not the phone's Back
let ownBack = false;

function stepTo(view) {
	if (! phone.matches)
		return;
	let s = history.state || {};
	if (view != 'side' && foldersHome() && ! s.notesList && ! s.notesNote)
		history.pushState({notesList: true}, '');
	if (view == 'detail' && ! (history.state || {}).notesNote)
		history.pushState({notesNote: true}, '');
}

function stepBack(key) {
	if (phone.matches && history.state && history.state[key]) {
		ownBack = true;
		history.back();
	}
}

window.addEventListener('popstate', () => {
	if (ownBack) {
		ownBack = false;
		return;
	}
	if (! phone.matches || grant == null)
		return;
	let view = $('app').className.substring(5);
	// a dialog or a menu closes as Cancel and Escape do, and the screen under it keeps its step
	if (! $('dialog').hidden || MENUS.some(([b, m]) => ! $(m).hidden)) {
		if (! $('dialog').hidden)
			$('dialog').dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
		closeMenus();
		stepTo(view);
		return;
	}
	// the screen to choose another folder goes as its Cancel does, and the screen under it keeps its step
	if (! $('setup').hidden) {
		if ($('setup').dataset.mode == 'change') {
			showApp();
			render();
			stepTo(view);
		}
		return;
	}
	if (view == 'detail') {
		// the step back first, so a note kept open after "Save changes?" still has it
		if (current != null && isDirty(current))
			stepTo('detail');
		goBack();
	} else if (view == 'list' && foldersHome()) {
		setView('side');
		render();
	}
});

// a wide screen narrowed to a phone's, as a tablet turned upright: what is in sight gets its steps
phone.addEventListener('change', () => {
	if (grant == null)
		return;
	if (phone.matches && $('app').className == 'show-side' && ! foldersHome())
		setView('list');
	if (phone.matches)
		stepTo($('app').className.substring(5));
	applyRail();
	render();
});

// ------------------------------------------------------------------ rendering

function el(tag, attrs, children) {
	let e = document.createElement(tag);
	for (let [k, v] of Object.entries(attrs || {})) {
		if (k == 'text')
			e.textContent = v;
		else if (k == 'html')
			e.innerHTML = v;
		else if (k.startsWith('on'))
			e.addEventListener(k.substring(2), v);
		else if (v != null && v !== false)
			e.setAttribute(k, v === true ? '' : v);
	}
	for (let c of [].concat(children || []))
		if (c != null)
			e.append(c);
	return e;
}

function svg(path, cls) {
	return el('span', {class: 'svg-wrap', html: '<svg ' + (cls ? 'class="' + cls + '" ' : '') + 'viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + path + '</svg>'}).firstChild;
}

function p(content, cls) {
	return el('p', {class: cls}, content);
}

function strong(text) {
	return el('strong', {text: text});
}

// a translated sentence with <b>…</b> in it, as text and bold parts: what fills it in only ever becomes text
function richText(key, ...args) {
	return template(key, args[0]).split(/<b>(.*?)<\/b>/).map((part, i) => i % 2 ? strong(fill(part, args)) : fill(part, args));
}

// text with what was searched for marked in it, in any case
function marked(text, q) {
	let lower = text.toLowerCase(), needle = q.toLowerCase();
	// a letter whose lower case is longer, such as İ, would put the marks in the wrong places
	if (! needle || lower.length != text.length)
		return [text];
	let parts = [], at = 0, i;
	while ((i = lower.indexOf(needle, at)) >= 0) {
		parts.push(text.substring(at, i), el('mark', {text: text.substring(i, i + needle.length)}));
		at = i + needle.length;
	}
	parts.push(text.substring(at));
	return parts;
}

// how a note begins, or, when what was searched for is further in, the words around it
function excerptOf(n, q) {
	let body = n.body;
	let start = 0;
	let i = q ? body.toLowerCase().indexOf(q.toLowerCase()) : -1;
	if (i > 60)
		start = Math.max(body.lastIndexOf(' ', i - 30) + 1, i - 60);
	let text = body.substring(start, start + 240).replace(/\s+/g, ' ').trim();
	return text && start > 0 ? '…' + text : text;
}

function formatDate(d) {
	if (d == null)
		return '';
	let now = new Date();
	let day = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
	let days = Math.round((day(now) - day(d)) / 86400000);
	let time = d.toLocaleTimeString(locale, {hour: '2-digit', minute: '2-digit'});
	if (days == 0)
		return t('today', time);
	if (days == 1)
		return t('yesterday', time);
	return d.toLocaleDateString(locale, d.getFullYear() == now.getFullYear()
		? {day: 'numeric', month: 'short'} : {day: 'numeric', month: 'short', year: 'numeric'});
}

// side, list or detail: on a phone the one screen shown
function setView(view) {
	$('app').className = 'show-' + view;
}

function showSetup(mode) {
	$('setup').dataset.mode = mode;
	let path = grant ? grant.path : '';
	$('setupTitle').textContent = {first: t('setupFirstTitle'), change: t('setupChangeTitle'),
		unreachable: t('setupUnreachableTitle')}[mode];
	$('setupText').textContent = {first: t('setupFirstText'), change: t('setupChangeText', path),
		unreachable: t('setupUnreachableText', path)}[mode];
	$('setupCancel').hidden = mode != 'change';
	$('setupRetry').hidden = mode != 'unreachable';
	$('setup').hidden = false;
	$('panes').hidden = true;
	$('fabNew').hidden = true;
}

function showUnreachable() {
	showSetup('unreachable');
}

function showApp() {
	$('setup').hidden = true;
	$('panes').hidden = false;
}

// The tree's own keyboard, as WAI-ARIA's tree view pattern has it: one Tab stop, the arrows to move, Right and Left to
// open and close, Enter to show a folder's notes. Each folder is a level deeper than the one it is in, up to five
// levels of indent, so a deep folder keeps room for its name.
function rove(to) {
	for (let r of to.parentNode.children)
		r.tabIndex = -1;
	to.tabIndex = 0;
}

function renderSide() {
	let ul = $('tree');
	let had = ul.contains(document.activeElement) ? document.activeElement.dataset.path : null;
	ul.textContent = '';
	let counts = new Map();
	for (let n of notes)
		if (n.name != null)
			counts.set(n.dir, (counts.get(n.dir) || 0) + 1);
	let walk = (paths, level) => paths.forEach((path, i) => {
		let f = folders.get(path);
		if (f == null)
			return;
		let parent = f.subs.length > 0;
		let open = parent && openFolders.has(path);
		let count = counts.get(path) || 0;
		ul.append(el('li', {role: 'treeitem', class: 'tree-row l' + Math.min(level - 1, 4), 'data-path': path, title: folderLabel(path),
			tabindex: '-1', 'aria-level': level, 'aria-setsize': paths.length, 'aria-posinset': i + 1,
			'aria-expanded': parent ? String(open) : null, 'aria-selected': String(path == here)}, [
			el('span', {class: 'twist'}, parent ? [svg(ICONS.chevR)] : []),
			svg(ICONS.folder, 'folder-icon'), el('span', {class: 'tree-label', text: folderLabel(path)}),
			count ? el('span', {class: 'count', text: count}) : null]));
		if (open)
			walk(f.subs, level + 1);
	});
	walk([''], 1);
	let rows = [...ul.children];
	let focus = rows.find(r => r.dataset.path === had);
	let stop = focus || rows.find(r => r.getAttribute('aria-selected') == 'true') || rows[0];
	if (stop)
		rove(stop);
	if (focus && document.hasFocus())
		focus.focus({preventScroll: true});
	// as Peergos shows a path: what is above the folder gives way first, so its own name stays in view
	let path = $('folderPath'), cut = grant.path.lastIndexOf('/');
	path.textContent = '';
	path.append(el('span', {class: 'path-head', text: cut > 0 ? grant.path.substring(0, cut) : grant.path}),
		el('span', {class: 'path-tail', text: cut > 0 ? grant.path.substring(cut) : ''}));
	path.title = grant.path;
}

function toggleFolder(li, open) {
	if (open)
		openFolders.add(li.dataset.path);
	else
		openFolders.delete(li.dataset.path);
	renderSide();
}

// each note's row keeps its key across drawings, so the keyboard stays on it
let ids = new WeakMap(), lastId = 0;
function keyOf(n) {
	if (! ids.has(n))
		ids.set(n, String(++lastId));
	return ids.get(n);
}

// a note's row: what it is called, how it begins, and when it changed; while searching, the folder it is in
function noteRow(n, q) {
	let dirty = isDirty(n);
	let title = n.title.trim() || UNTITLED;
	let when = n.name == null ? t('notSavedYet') : dirty ? t('editedNotSaved') : formatDate(n.modified);
	let sync = n.title.trim() ? syncProblem(n.title.trim(), false) : null;
	let excerpt = excerptOf(n, q);
	return el('li', {class: 'entry' + (n == current ? ' current' : '')}, [
		// a long title is cut to fit the row, so the whole of it is the tooltip
		el('button', {type: 'button', class: 'open', 'data-key': keyOf(n), title: title, 'aria-current': n == current ? 'true' : null,
			onclick: () => openNote(n)}, [
			el('span', {class: 'name'}, marked(title, q)),
			excerpt ? el('span', {class: 'excerpt'}, marked(excerpt, q)) : null,
			el('span', {class: 'sub'}, [
				dirty ? el('span', {class: 'dot'}) : null,
				el('span', {class: 'when', text: when}),
				sync ? el('span', {class: 'sync', title: t('syncWarnShort')}, [svg(ICONS.warn), el('span', {class: 'sr', text: t('syncWarnShort')})]) : null,
				q ? el('span', {class: 'in', title: t('inFolder', folderLabel(n.dir)), text: t('inFolder', folderLabel(n.dir))}) : null]),
			dirty ? el('span', {class: 'sr', text: t('unsavedChanges')}) : null]),
	]);
}

// the note a search names exactly: in the folder in sight, else anywhere
function exactNote(q) {
	let lower = q.toLowerCase();
	let named = notes.filter(n => n.title.trim().toLowerCase() == lower);
	return named.find(n => n.dir == here) || named[0] || null;
}

function renderList() {
	let ul = $('notes');
	let at = document.activeElement;
	let had = ul.contains(at) ? at.dataset.key : null;
	ul.textContent = '';
	let q = $('search').value.trim();
	let lower = q.toLowerCase();
	let list;
	if (q) {
		// what has it in its title first, then what has it in its text
		let inTitle = n => n.title.toLowerCase().includes(lower);
		list = notes.filter(n => inTitle(n) || n.body.toLowerCase().includes(lower));
		list = list.filter(inTitle).concat(list.filter(n => ! inTitle(n)));
	} else {
		list = notes.filter(n => n.dir == here);
	}
	// what was typed, as the title of a new note here: nothing is saved until Save
	let exact = q ? exactNote(q) : null;
	let make = q && ! readOnly() && ! (exact != null && exact.dir == here);
	if (make)
		ul.append(el('li', {class: 'entry make'}, [el('button', {type: 'button', class: 'open', 'data-key': 'make', onclick: () => startNewNote(q)}, [
			svg(ICONS.plus, 'make-icon'), el('span', {class: 'name'}, richText('makeNote', q)), el('kbd', {class: 'wide-only', 'aria-hidden': 'true', text: '↵'})])]));
	for (let n of list)
		ul.append(noteRow(n, q));
	if (list.length == 0 && ! make)
		ul.append(el('li', {class: 'empty', text: q ? t('noMatch') : t('noNotesYet')}));
	$('listTitle').textContent = folderLabel(here);
	$('listTitle').title = drivePath(here);
	$('listCount').textContent = t('noteCount', list.filter(n => n.name != null).length);
	$('sort').hidden = rich === false;
	$('sort').value = Layout.get('sort', 'changed') == 'name' ? 'name' : 'changed';
	let again = had == null ? null : [...ul.querySelectorAll('[data-key]')].find(b => b.dataset.key === had);
	if (again && document.hasFocus())
		again.focus({preventScroll: true});
}

let listTimer = null;
function renderListSoon() {
	if (listTimer == null) {
		listTimer = setTimeout(() => {
			listTimer = null;
			if (grant != null) {
				renderSide();
				renderList();
				// the note open, if it has just been read, takes its text
				renderEditor();
			}
		}, 250);
	}
}

function renderEditor() {
	let n = current;
	$('editor').hidden = n == null;
	$('noNote').hidden = n != null;
	if (n == null) {
		$('noNoteText').textContent = notes.some(m => m.dir == here) ? t('pickNote') : t('folderEmpty');
		$('emptyNewButton').hidden = readOnly();
		shown = {note: null, loaded: false};
		return;
	}
	// the fields take a note's text when it is opened or has been read, never while it is typed in
	if (shown.note != n || shown.loaded != n.loaded) {
		$('title').value = n.title;
		$('body').value = n.loaded ? n.body : '';
		shown = {note: n, loaded: n.loaded};
	}
	renderState();
}

// the title wraps, and is as tall as its lines; out of sight it can't be measured, and is when it is next drawn
function fitTitle() {
	let title = $('title');
	if (title.offsetParent == null)
		return;
	title.style.height = 'auto';
	title.style.height = title.scrollHeight + 'px';
}

// what changes as the note is typed in: the status, the buttons, the title's hints and the menu
function renderState() {
	let n = current;
	if (n == null)
		return;
	let dirty = isDirty(n);
	let problem = titleProblem(n);
	let status = $('status');
	status.textContent = '';
	if (busy)
		status.append(t('saving'));
	else if (! n.loaded)
		status.append(t('loading'));
	else if (dirty)
		status.append(el('span', {class: 'dot'}), t('unsavedChanges'));
	else if (n.name == null)
		status.append(t('newNotSaved'));
	else
		status.append(svg(ICONS.tick, 'tick'), t('saved', formatDate(n.modified)));
	// where the buttons leave it little room, it is cut, and whole on its tooltip
	status.title = status.textContent;
	let ro = readOnly();
	let save = $('saveButton');
	save.disabled = busy || ro || ! n.loaded || ! dirty || problem != null;
	// filled while there is something to save
	save.classList.toggle('primary', dirty);
	save.hidden = ro;
	$('menuMove').hidden = ro;
	$('menuMove').disabled = busy || ! n.loaded || n.name == null || dirty;
	$('menuMove').title = n.name == null || dirty ? t('saveToMove') : '';
	$('menuDelete').hidden = ro;
	$('menuDelete').disabled = busy || ! n.loaded;
	$('title').readOnly = ro || ! n.loaded;
	$('body').readOnly = ro || ! n.loaded;
	let showProblem = problem != null && (dirty || n.name != null) && ! ro;
	$('title').classList.toggle('bad', showProblem);
	$('titleProblem').hidden = ! showProblem;
	$('titleProblem').textContent = showProblem ? problem : '';
	let typed = n.title.trim();
	let sync = typed && ! ro && ! showProblem ? syncProblem(typed, false) : null;
	$('syncWarn').hidden = sync == null;
	if (sync != null) {
		$('syncWarnText').textContent = '';
		$('syncWarnText').append(...syncText(sync, false));
		$('syncFix').textContent = t('renameTo', syncSafe(typed));
	}
	$('menuFileName').textContent = n.name != null ? n.name : titleToSave(n, n.title) + EXT;
	$('menuFilePath').textContent = drivePath(n.dir);
	fitTitle();
}

function render() {
	if (grant == null)
		return;
	let ro = readOnly();
	$('readOnly').hidden = ! ro;
	$('newButton').hidden = ro;
	$('fabNew').hidden = ro || $('panes').hidden;
	// a server from before the details can't make a folder
	$('newFolderButton').hidden = ro || rich === false;
	$('newFolderButton').disabled = busy;
	$('menuNewFolder').hidden = ro || rich === false;
	$('changeFolder').disabled = busy;
	$('menuChangeFolder').disabled = busy;
	$('listBack').hidden = ! foldersHome();
	renderSide();
	renderList();
	renderEditor();
}

// ------------------------------------------------------------------ dialogs, menus and notices

// Shows a question and resolves with the key of the button pressed; null in actions is the gap that pushes
// the rest to the right, and Escape answers with cancel. ready gets the buttons by key, and done, to wire up a field.
function ask({title, body, actions, cancel, focus, ready}) {
	return new Promise(resolve => {
		let scrim = $('dialog');
		let behind = ['setup', 'panes', 'fabNew'].map($);
		$('dialogTitle').textContent = title;
		let bodyEl = $('dialogBody');
		bodyEl.textContent = '';
		bodyEl.append(...body);
		let row = $('dialogActions');
		row.textContent = '';
		let opener = document.activeElement;
		let done = key => {
			scrim.hidden = true;
			behind.forEach(e => e.inert = false);
			document.removeEventListener('keydown', onKey, true);
			if (opener && opener.focus && opener.isConnected)
				opener.focus();
			resolve(key);
		};
		let onKey = e => {
			if (e.key == 'Escape') {
				e.preventDefault();
				e.stopPropagation();
				done(cancel);
			}
		};
		let buttons = {}, last = null;
		for (let a of actions) {
			if (a == null) {
				row.append(el('span', {class: 'spacer'}));
				continue;
			}
			last = buttons[a.key] = el('button', {type: 'button', class: a.cls, disabled: a.disabled, text: a.label, onclick: () => done(a.key)});
			row.append(last);
		}
		if (ready)
			ready(buttons, done);
		document.addEventListener('keydown', onKey, true);
		// out of reach, by keyboard too, while the question is asked
		behind.forEach(e => e.inert = true);
		scrim.hidden = false;
		let primary = focus || row.querySelector('button.primary:not(:disabled)') || last;
		if (primary)
			primary.focus();
	});
}

// a menu's own keyboard, as WAI-ARIA's menu button has it: Down and Up through its items, Escape back to its button
const MENUS = [['moreButton', 'noteMenu'], ['folderButton', 'folderMenu']];

function menuItems(menu) {
	return [...$(menu).querySelectorAll('[role^="menuitem"]')].filter(b => ! b.disabled && ! b.hidden);
}

function openMenu(button, menu) {
	closeMenus();
	$(menu).hidden = false;
	$(button).setAttribute('aria-expanded', 'true');
	let first = menuItems(menu)[0];
	if (first)
		first.focus();
}

function closeMenus(focusButton) {
	for (let [b, m] of MENUS) {
		if ($(m).hidden)
			continue;
		$(m).hidden = true;
		$(b).setAttribute('aria-expanded', 'false');
		if (focusButton)
			$(b).focus();
	}
}

for (let [b, m] of MENUS) {
	$(b).addEventListener('click', () => $(m).hidden ? openMenu(b, m) : closeMenus());
	$(m).addEventListener('keydown', e => {
		let list = menuItems(m), i = list.indexOf(document.activeElement);
		let to = {ArrowDown: list[(i + 1) % list.length], ArrowUp: list[(i - 1 + list.length) % list.length],
			Home: list[0], End: list[list.length - 1]}[e.key];
		if (e.key == 'Escape') {
			e.preventDefault();
			e.stopPropagation();
			closeMenus(true);
		} else if (e.key == 'Tab') {
			closeMenus();
		} else if (to) {
			e.preventDefault();
			to.focus();
		}
	});
}
// a click anywhere else closes a menu
document.addEventListener('pointerdown', e => {
	if (! MENUS.some(([b, m]) => $(b).contains(e.target) || $(m).contains(e.target)))
		closeMenus();
});

let noticeTimer = null;
function notice(text) {
	let toast = $('toast');
	toast.textContent = text;
	toast.hidden = false;
	clearTimeout(noticeTimer);
	noticeTimer = setTimeout(() => toast.hidden = true, 6000);
}

// ------------------------------------------------------------------ the sidebar's width

// Below 1100 px the sidebar folds to a rail, so the note keeps its room; its button folds and unfolds it, and what was
// chosen is kept for screens as wide. Its edge drags it wider or narrower, and the width is kept for every screen,
// drawn no wider than leaves the note its room there.
const roomy = window.matchMedia('(min-width: 1100px)');
const SIDE_MIN = 180, SIDE_MAX = 400, SIDE_STEP = 16, NOTE_ROOM = 360;

function sideStyle(name) {
	return parseFloat(getComputedStyle($('panes')).getPropertyValue(name));
}

// as wide as leaves the note its room, but never narrower than the default, which the narrowest screens give it less
function sideMax() {
	return Math.max(sideStyle('--side-preset'), Math.min(SIDE_MAX, window.innerWidth - sideStyle('--list') - NOTE_ROOM));
}

// the width kept, as it can be drawn here; one that isn't a width (0, garbled) is the default, not a hidden sidebar
function sideWidth() {
	let w = Layout.get('sideWidth', 0);
	if (! (Number.isFinite(w) && w > 0))
		w = sideStyle('--side-preset');
	return Math.round(Math.min(sideMax(), Math.max(SIDE_MIN, w)));
}

function isRail() {
	return Layout.get(roomy.matches ? 'railWide' : 'railNarrow', ! roomy.matches);
}

function drawSide(rail, width) {
	$('panes').classList.toggle('railed', rail);
	$('panes').style.setProperty('--side-width', width + 'px');
	let label = t(rail ? 'showSidebar' : 'hideSidebar');
	$('railButton').setAttribute('aria-label', label);
	$('railButton').title = label;
	$('railButton').setAttribute('aria-expanded', String(! rail));
	// a WAI-ARIA window splitter: where it is, from folded to the rail to as wide as it may be
	let handle = $('sideHandle');
	handle.setAttribute('aria-valuemin', sideStyle('--rail'));
	handle.setAttribute('aria-valuemax', sideMax());
	handle.setAttribute('aria-valuenow', rail ? sideStyle('--rail') : width);
}

function applyRail() {
	drawSide(isRail(), sideWidth());
}

function setRail(rail) {
	Layout.set(roomy.matches ? 'railWide' : 'railNarrow', rail);
	applyRail();
}

function setSide(rail, width) {
	if (! rail)
		Layout.set('sideWidth', width);
	setRail(rail);
}

roomy.addEventListener('change', applyRail);
window.addEventListener('resize', applyRail);
$('railButton').addEventListener('click', () => setRail(! $('panes').classList.contains('railed')));

// The edge: dragged, it follows the pointer, and let go less than halfway from the rail to the narrowest the sidebar
// is, it folds; a double click, or Enter, folds and unfolds it. The arrow keys move it, and Home and End take it to
// the narrowest and the widest, as WAI-ARIA's window splitter.
let sideDrag = null;

function sideAt(width) {
	if (width < (sideStyle('--rail') + SIDE_MIN) / 2)
		return {rail: true, width: sideWidth()};
	return {rail: false, width: Math.round(Math.min(sideMax(), Math.max(SIDE_MIN, width)))};
}

function endSideDrag(keep) {
	if (sideDrag == null)
		return;
	let to = sideDrag.to;
	sideDrag = null;
	document.documentElement.classList.remove('resizing');
	if (keep && to != null)
		setSide(to.rail, to.width);
	else
		applyRail();
}

$('sideHandle').addEventListener('pointerdown', e => {
	if (e.button != 0)
		return;
	e.preventDefault();
	$('sideHandle').setPointerCapture(e.pointerId);
	sideDrag = {x: e.clientX, from: $('side').getBoundingClientRect().width, to: null};
	document.documentElement.classList.add('resizing');
});
$('sideHandle').addEventListener('pointermove', e => {
	// a click that wobbles a pixel is still a click, and leaves the width kept as it was
	if (sideDrag == null || sideDrag.to == null && Math.abs(e.clientX - sideDrag.x) < 3)
		return;
	sideDrag.to = sideAt(sideDrag.from + e.clientX - sideDrag.x);
	drawSide(sideDrag.to.rail, sideDrag.to.width);
});
$('sideHandle').addEventListener('pointerup', () => endSideDrag(true));
$('sideHandle').addEventListener('pointercancel', () => endSideDrag(false));
// let go where the page didn't see it, the window left say: kept as drawn, and the pointer no longer resizing
$('sideHandle').addEventListener('lostpointercapture', () => endSideDrag(true));
$('sideHandle').addEventListener('dblclick', () => setRail(! isRail()));
$('sideHandle').addEventListener('keydown', e => {
	// Alt+Left is the browser's Back, and the other modified keys are the browser's too
	if (e.altKey || e.ctrlKey || e.metaKey)
		return;
	let rail = isRail(), width = sideWidth();
	if (e.key == 'Enter') {
		if (! e.repeat)
			setRail(! rail);
	} else if (e.key == 'ArrowLeft') {
		if (! rail)
			setSide(false, Math.max(SIDE_MIN, width - SIDE_STEP));
	} else if (e.key == 'ArrowRight')
		setSide(false, rail ? SIDE_MIN : Math.min(sideMax(), width + SIDE_STEP));
	else if (e.key == 'Home')
		setSide(false, SIDE_MIN);
	else if (e.key == 'End')
		setSide(false, sideMax());
	else
		return;
	e.preventDefault();
});

// ------------------------------------------------------------------ wiring

function applyTheme(theme) {
	document.documentElement.setAttribute('data-theme', theme == 'dark-mode' ? 'dark' : 'light');
}

// a view setting, so per device, as the Address Book remembers its open book: wrapping is on unless turned off
function applyWrap() {
	let wrap = stored(KEYS.wrap) !== 'false';
	$('body').classList.toggle('nowrap', ! wrap);
	$('body').setAttribute('wrap', wrap ? 'soft' : 'off');
	$('menuWrap').setAttribute('aria-checked', String(wrap));
}

$('title').addEventListener('input', e => {
	if (current == null)
		return;
	// a title is one line: what is pasted in on several comes as one
	if (/[\r\n]/.test(e.target.value))
		e.target.value = e.target.value.replace(/\s*[\r\n]+\s*/g, ' ');
	current.title = e.target.value;
	scheduleDraft();
	renderList();
	renderState();
});
// Enter goes on to the note's text, as Tab does
$('title').addEventListener('keydown', e => {
	if (e.key == 'Enter' && ! e.isComposing) {
		e.preventDefault();
		$('body').focus();
		$('body').setSelectionRange(0, 0);
	}
});
$('body').addEventListener('input', e => {
	if (current == null)
		return;
	current.body = e.target.value;
	scheduleDraft();
	renderList();
	renderState();
});
$('syncFix').addEventListener('click', () => {
	if (current == null || readOnly())
		return;
	current.title = syncSafe(current.title.trim());
	$('title').value = current.title;
	scheduleDraft();
	renderList();
	renderState();
	$('title').focus();
});

// the search finds notes in every folder listed; Enter opens the one with that title, or makes it here
$('search').addEventListener('input', () => renderList());
$('search').addEventListener('keydown', e => {
	let q = $('search').value.trim();
	if (e.key == 'Enter' && q && ! e.isComposing) {
		e.preventDefault();
		let exact = exactNote(q);
		if (exact != null && (exact.dir == here || readOnly()))
			openNote(exact);
		else if (! readOnly())
			startNewNote(q);
	} else if (e.key == 'ArrowDown') {
		let first = $('notes').querySelector('button.open');
		if (first) {
			e.preventDefault();
			first.focus();
		}
	} else if (e.key == 'Escape' && $('search').value) {
		// in every browser, not only those that clear a search field themselves
		e.preventDefault();
		$('search').value = '';
		renderList();
	}
});
$('notes').addEventListener('keydown', e => {
	if (e.key != 'ArrowDown' && e.key != 'ArrowUp')
		return;
	let rows = [...$('notes').querySelectorAll('button.open')];
	let i = rows.indexOf(document.activeElement);
	if (i < 0)
		return;
	e.preventDefault();
	let to = e.key == 'ArrowDown' ? rows[i + 1] : i == 0 ? $('search') : rows[i - 1];
	if (to)
		to.focus();
});
$('sort').addEventListener('change', e => {
	Layout.set('sort', e.target.value);
	sortNotes();
	renderList();
});

$('tree').addEventListener('click', e => {
	let li = e.target.closest('[role="treeitem"]');
	if (li == null)
		return;
	rove(li);
	if (e.target.closest('.twist') && li.hasAttribute('aria-expanded'))
		toggleFolder(li, li.getAttribute('aria-expanded') == 'false');
	else
		openFolder(li.dataset.path);
});
$('tree').addEventListener('keydown', e => {
	let li = e.target.closest('[role="treeitem"]');
	if (li == null || e.altKey || e.ctrlKey || e.metaKey)
		return;
	let rows = [...$('tree').children];
	let i = rows.indexOf(li), level = Number(li.getAttribute('aria-level'));
	let expanded = li.getAttribute('aria-expanded');
	let move = to => {
		if (to) {
			rove(to);
			to.focus();
		}
	};
	if (e.key == 'ArrowDown')
		move(rows[i + 1]);
	else if (e.key == 'ArrowUp')
		move(rows[i - 1]);
	else if (e.key == 'Home')
		move(rows[0]);
	else if (e.key == 'End')
		move(rows[rows.length - 1]);
	else if (e.key == 'ArrowRight' && expanded == 'false')
		toggleFolder(li, true);
	else if (e.key == 'ArrowRight' && expanded == 'true')
		move(rows[i + 1]);
	else if (e.key == 'ArrowLeft' && expanded == 'true')
		toggleFolder(li, false);
	else if (e.key == 'ArrowLeft')
		move(rows.slice(0, i).reverse().find(r => Number(r.getAttribute('aria-level')) < level));
	else if ((e.key == 'Enter' || e.key == ' ') && ! e.repeat)
		openFolder(li.dataset.path);
	else if (e.key != 'Enter' && e.key != ' ')
		return;
	e.preventDefault();
});

// a tooltip is desktop only, so a tap or a key opens the whole path out, and another closes it
$('folderPath').addEventListener('click', () => $('folderPath').setAttribute('aria-expanded', $('folderPath').classList.toggle('open')));
$('newButton').addEventListener('click', () => startNewNote());
$('fabNew').addEventListener('click', () => startNewNote());
$('emptyNewButton').addEventListener('click', () => startNewNote());
$('newFolderButton').addEventListener('click', () => askNewFolder());
$('saveButton').addEventListener('click', () => save());
$('backButton').addEventListener('click', () => goBack());
$('listBack').addEventListener('click', () => {
	setView('side');
	stepBack('notesList');
	render();
});
$('menuMove').addEventListener('click', () => {
	closeMenus(true);
	askMove(current);
});
$('menuWrap').addEventListener('click', () => {
	store(KEYS.wrap, $('menuWrap').getAttribute('aria-checked') == 'true' ? 'false' : 'true');
	applyWrap();
});
$('menuDelete').addEventListener('click', () => {
	closeMenus(true);
	if (current)
		askDelete(current);
});
$('menuNewFolder').addEventListener('click', () => {
	closeMenus(true);
	askNewFolder();
});
let changeFolder = () => leaveCurrent(t('saveBeforeChange'), () => showSetup('change'));
$('changeFolder').addEventListener('click', changeFolder);
$('menuChangeFolder').addEventListener('click', () => {
	closeMenus(true);
	changeFolder();
});
$('setupChoose').addEventListener('click', () => chooseFolder());
$('setupCancel').addEventListener('click', () => {
	showApp();
	render();
});
$('setupRetry').addEventListener('click', () => useGrant(grant));
window.addEventListener('pagehide', flushDraft);
document.addEventListener('visibilitychange', () => {
	if (document.hidden)
		flushDraft();
});
document.addEventListener('keydown', e => {
	let ctrl = (e.ctrlKey || e.metaKey) && ! e.altKey;
	if (ctrl && (e.key == 's' || e.key == 'S')) {
		e.preventDefault();
		if ($('dialog').hidden)
			save();
	} else if (ctrl && (e.key == 'k' || e.key == 'K') && grant != null && ! $('panes').hidden && $('dialog').hidden
			&& ! (phone.matches && $('app').className != 'show-list')) {
		e.preventDefault();
		$('search').focus();
		$('search').select();
	}
});

async function start() {
	translatePage();
	applyTheme(params.get('theme'));
	applyWrap();
	applyRail();
	let grants = [];
	try {
		let r = await fetch(API + '/grants/');
		if (r.ok)
			grants = await r.json();
	} catch (e) {}
	let remembered = stored(KEYS.grant);
	let writable = grants.filter(g => g.write);
	let g = grants.find(x => x.grantId == remembered) || (writable.length == 1 ? writable[0] : null);
	if (g == null) {
		showSetup('first');
		return;
	}
	await useGrant(g);
}

start();
