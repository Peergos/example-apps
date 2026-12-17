// Passwords: logins, one-time codes, cards, identities, notes and keys, kept in the app's own folder of the
// user's Peergos storage, as Bitwarden's plain export keeps them.
'use strict';

const API = '/peergos-api/v0';

let vault = null;
let currentId = null;       // the item open in the right pane
let mode = 'view';          // or 'edit'
let draft = null;           // the copy being edited
let shownDraft = null;      // the draft the form was last drawn for
let revealed = new Set();   // the secrets of the open item that are showing
// what the list shows, as the sidebar picks it: all, favourites, codes, type:<type>, other, folder:<id>, none (no
// folder) or c:<collection id>
let nav = 'all';
let query = '';
let saving = false;
let importing = false;
let exporting = false;
// the items whose star is being saved, whose Edit waits for a save, and those being deleted: an item view drawn
// meanwhile shows them busy
let starsSaving = new Set();
let editsWaiting = new Map();
// an import still writing its files, which an edit waits for: it starts from the files listed
let importDone = Promise.resolve();
// and this device's saves of an item, its files still going up included, which an edit of that item waits for too
let savesOf = new Map();
let deleting = new Set();
// a change to the folders still being written
let foldersWaiting = false;
const collator = new Intl.Collator(locale, {sensitivity: 'base', numeric: true});

// How the app is laid out on this device: the list's order, the sidebar's width, folded or not and its sections folded.
// Not in the vault, which every device shares, and nothing about what the vault holds: no names, no ids. Kept where the
// browser allows it; where it doesn't, for as long as the app is open.
const Layout = (() => {
	const KEY = 'passwords-layout';
	let kept = {};
	try {
		let read = JSON.parse(localStorage.getItem(KEY));
		if (read != null && typeof read == 'object' && ! Array.isArray(read))
			kept = read;
	} catch (e) {}
	return {
		// one kept that isn't of the kind asked for, garbled say, is as none
		get: (key, otherwise) => {
			let v = kept[key];
			let fits = otherwise === undefined || (Array.isArray(otherwise) ? Array.isArray(v) : typeof v == typeof otherwise);
			return v !== undefined && fits ? v : otherwise;
		},
		set: (key, value) => {
			kept[key] = value;
			try {
				localStorage.setItem(KEY, JSON.stringify(kept));
			} catch (e) {}
		},
	};
})();
// the folders open in the tree, by id: for as long as the app is open
let openFolders = new Set();

// ------------------------------------------------------------ what the list shows

function itemName(item) {
	return typeof item.name == 'string' && item.name.trim() ? item.name : t('noName');
}

function typeData(item) {
	let key = Types.of(item).key;
	return item[key] && typeof item[key] == 'object' ? item[key] : {};
}

function hasValue(v) {
	return v != null && v !== '';
}

// the line under a name: what tells two items apart, never a secret
function subtitle(item) {
	let ty = Types.of(item);
	let d = typeData(item);
	switch (ty.key) {
	case 'login':
		if (hasValue(d.username))
			return d.username;
		if (d.uris && d.uris.length && d.uris[0].uri)
			return d.uris[0].uri;
		return hasValue(d.password) ? '' : hasValue(d.totp) ? t('codeOnly') : '';
	case 'card': {
		let last = hasValue(d.number) ? String(d.number).replace(/\s/g, '').slice(-4) : '';
		let brand = hasValue(d.brand) ? shownTypeValue(ty.fields.find(f => f.name == 'brand'), d.brand) : '';
		return [brand, last ? t('endingIn', last) : ''].filter(Boolean).join(' · ') || t('type_card');
	}
	case 'identity':
		return [d.firstName, d.lastName].filter(hasValue).join(' ') || d.email || t('type_identity');
	case 'sshKey':
		return d.keyFingerprint || t('type_sshKey');
	case 'secureNote':
		return t('type_secureNote');
	default:
		return t('type_unknown');
	}
}

// what a search looks in: names, notes, usernames, websites and every field that isn't secret
function searchText(item) {
	let ty = Types.of(item);
	let d = typeData(item);
	let parts = [item.name, item.notes];
	for (let f of ty.fields)
		if (f.kind != 'secret' && f.kind != 'secretMultiline' && f.name != 'password' && hasValue(d[f.name]))
			parts.push(d[f.name]);
	if (ty.key == 'login')
		for (let u of d.uris || [])
			parts.push(u.uri);
	for (let f of item.fields || []) {
		parts.push(f.name);
		if (f.type == 0)
			parts.push(f.value);
	}
	return parts.filter(hasValue).join('\n').toLocaleLowerCase(locale);
}

// a login's one-time code, if it has one this app can read
function codeOf(item) {
	let d = typeData(item);
	return Types.of(item).key == 'login' && hasValue(d.totp) ? Totp.parse(d.totp) : null;
}

// whether an item is in what the sidebar picked; folders is the ids of the folders there are, as text
function inNav(item, pick, folders) {
	if (pick == 'favourites')
		return !! item.favorite;
	if (pick == 'codes')
		return codeOf(item) != null;
	if (pick == 'other')
		return Types.of(item).key == 'unknown';
	// an item whose folder was deleted on another device has none, as in the editor
	if (pick == 'none')
		return item.folderId == null || ! folders.has(String(item.folderId));
	if (pick.startsWith('type:'))
		return Types.of(item).key != 'unknown' && String(item.type) == pick.substring(5);
	// the folder's own id, which an import may have kept as a number
	if (pick.startsWith('folder:'))
		return item.folderId != null && String(item.folderId) == pick.substring(7);
	if (pick.startsWith('c:'))
		return (item.collectionIds || []).some(c => String(c) == pick.substring(2));
	return true;
}

function folderIds() {
	return new Set(vault.folders.filter(f => f != null).map(f => String(f.id)));
}

function shownItems() {
	let q = query.trim().toLocaleLowerCase(locale);
	let folders = folderIds();
	let byName = (a, b) => collator.compare(itemName(a), itemName(b));
	// the latest change first, as Bitwarden and KeePassXC order by date; one with no date last
	let changed = item => Date.parse(item.revisionDate) || 0;
	return vault.items.filter(item => inNav(item, nav, folders) && (! q || searchText(item).includes(q)))
		.sort(Layout.get('sort') == 'changed' ? (a, b) => changed(b) - changed(a) || byName(a, b) : byName);
}

// The folders as a tree, read from the slashes in their names as Bitwarden nests them: "Work/Clients" is in "Work".
// One whose parent isn't there goes in the nearest folder that is, under the rest of its name ("Old/Contracts" in
// "Work" for "Work/Old/Contracts"), or at the top under its whole name. Only the names are stored, as Bitwarden has them.
// Of the vault shown, or of folders read again to be written.
function folderTree(folders = vault.folders) {
	let name = f => f.name == null ? '' : String(f.name);
	let sorted = folders.filter(f => f != null && typeof f == 'object').sort((a, b) => collator.compare(name(a), name(b)));
	let byName = new Map();
	for (let f of sorted)
		if (! byName.has(name(f)))
			byName.set(name(f), f);
	let nodes = new Map(sorted.map(f => [f, {folder: f, name: name(f), label: name(f), parent: null, children: []}]));
	for (let node of nodes.values())
		for (let at = node.name.lastIndexOf('/'); at > 0; at = node.name.lastIndexOf('/', at - 1)) {
			let parent = byName.get(node.name.substring(0, at));
			let rest = node.name.substring(at + 1);
			if (parent && rest.trim() != '') {
				node.parent = nodes.get(parent);
				node.label = rest;
				break;
			}
		}
	let top = [], byId = new Map();
	for (let node of nodes.values()) {
		(node.parent ? node.parent.children : top).push(node);
		if (! byId.has(String(node.folder.id)))
			byId.set(String(node.folder.id), node);
	}
	let order = list => {
		list.sort((a, b) => collator.compare(a.label, b.label));
		list.forEach(n => order(n.children));
	};
	order(top);
	return {top, of: id => byId.get(String(id)) || null};
}

// a folder's place: the folders it is in, then its own name
function folderPath(node) {
	let path = [];
	for (let n = node; n != null; n = n.parent)
		path.unshift(n.label);
	return path;
}

// how many items each sidebar entry holds, counted in one pass over the vault
function navCounts() {
	let counts = new Map();
	let add = key => counts.set(key, (counts.get(key) || 0) + 1);
	let folders = folderIds();
	for (let item of vault.items) {
		add('all');
		if (item.favorite)
			add('favourites');
		if (codeOf(item) != null)
			add('codes');
		add(Types.of(item).key == 'unknown' ? 'other' : 'type:' + item.type);
		add(item.folderId != null && folders.has(String(item.folderId)) ? 'folder:' + item.folderId : 'none');
		for (let c of new Set((item.collectionIds || []).map(String)))
			add('c:' + c);
	}
	return counts;
}

// the row's Copy: a login's password, the one thing reached for most, or for a login that holds only a one-time
// code, the code as it is now
function quickCopy(item) {
	let d = typeData(item);
	if (Types.of(item).key != 'login')
		return null;
	let code = codeOf(item);
	let copyCode = code == null ? null
		: {label: t('copyCodeOf', itemName(item)), run: async () => copyText((await Totp.code(code, Date.now())).code, t('oneTimeCode'))};
	// in the list of one-time codes, the code
	if (nav == 'codes' && copyCode)
		return copyCode;
	if (hasValue(d.password))
		return {label: t('copyPasswordOf', itemName(item)), run: () => copyText(d.password, t('f_login_password'))};
	return copyCode;
}

// ------------------------------------------------------------ rendering

// On a phone the app is three screens, home (the sidebar), a list and an item; wider, they are side by side
function setView(view) {
	$('app').className = 'show-' + view;
}

// On a phone a list opened from home and an item opened are screens of their own. The Peergos Android app, like a
// phone's browser, takes its back button to the web view's history, and closes the app when there is none: so each is
// a step in that history, and Back goes back a screen, asking first in an editor with changes. A list's step holds
// what it lists, so Back from a folder opened in another goes back to that one.
const phone = window.matchMedia('(max-width: 760px)');
// where the open item was opened from, where Back takes a phone: home (a favourite there) or the list
let itemFrom = 'list';

function openStep() {
	if (phone.matches && ! (history.state && history.state.passwordsItem))
		history.pushState({passwordsItem: true}, '');
}

function showDetail() {
	if ($('app').className != 'show-detail')
		itemFrom = phone.matches && $('app').className == 'show-home' ? 'home' : 'list';
	setView('detail');
}

// a wide screen narrowed to a phone's, as a tablet turned upright: an item open gets its step, and Back from it goes
// home; otherwise home shows, or the list a phone's step was left on. The sidebar, the list and the item are drawn for
// the screen they are on now.
phone.addEventListener('change', () => {
	let s = history.state || {};
	if (phone.matches && $('app').className == 'show-detail') {
		if (! s.passwordsItem)
			itemFrom = s.passwordsList != null ? 'list' : 'home';
		openStep();
	} else if (phone.matches) {
		setView(s.passwordsList != null ? 'list' : 'home');
		if (s.passwordsList == null)
			nav = 'all';
	}
	if (vault != null)
		render();
});

// back from the item, by the app's own back button, Escape, a delete or a new item left: to where it was opened from
// on a phone, and the step goes with it. The caller draws what has changed, so a long list is drawn once. A dialog up
// when the step goes, such as an import's after a delete, or Import's own once a new item is left for it, came after,
// as did an edit reopened in a new item's place: with keep, it isn't answered as Back
let keepDialog = false;
function toList(keep) {
	setView(phone.matches ? itemFrom : 'list');
	if (history.state && history.state.passwordsItem) {
		keepDialog = !! keep;
		history.back();
	}
}

// home on a phone: the sidebar, with nothing picked in it and nothing searched for
function showHome() {
	setView('home');
	nav = 'all';
	if (query != '') {
		query = '';
		$('search').value = '';
	}
	renderNav();
	renderList();
	focusInSight();
}

// what a sidebar entry holds, in the list: on a phone a screen of its own, a step in the history. A folder picked
// shows where it is: the folders it is in open in the tree.
function navTo(pick) {
	nav = pick;
	if (pick.startsWith('folder:'))
		for (let n = (folderTree().of(pick.substring(7)) || {}).parent; n != null; n = n.parent)
			openFolders.add(String(n.folder.id));
	if (phone.matches) {
		history.pushState({passwordsList: pick}, '');
		setView('list');
	}
	$('items').scrollTop = 0;
	renderNav();
	renderList();
	if (phone.matches)
		focusInSight();
}

// a pick whose folder or collection is gone, deleted on another device, say: the list shows everything instead
function navGone() {
	if (nav.startsWith('folder:'))
		return ! folderIds().has(nav.substring(7));
	if (nav.startsWith('c:'))
		return ! (vault.collections || []).some(c => c != null && String(c.id) == nav.substring(2));
	if (nav.startsWith('type:'))
		return Types.byType(Number(nav.substring(5))) == null;
	return false;
}

// when the button the keyboard was on has gone, hidden behind a phone's item or drawn again, the keyboard goes to the
// item's back arrow, or back to the row of the item left; unless it has gone to the page around the app
function focusInSight() {
	let at = document.activeElement;
	if (! document.hasFocus() || at != null && at != document.body && at.getClientRects().length > 0)
		return;
	// the open item's back arrow is a phone's; on a wide screen the list beside the item has the open row
	let back = $('app').className == 'show-detail' ? $('detail').querySelector('.head button.back') : null;
	if (back && back.getClientRects().length == 0)
		back = null;
	// a phone's home holds the favourites' rows, and the sidebar's entries
	let list = phone.matches && $('app').className == 'show-home' ? $('nav') : $('items');
	let current = list.querySelector('.row.current .open');
	let top = list.getBoundingClientRect().top, bottom = list.getBoundingClientRect().bottom;
	// on a phone's list no item is open beside it: the row of the one left is gone to only where the list is
	if (current && phone.matches && (current.getBoundingClientRect().bottom <= top || current.getBoundingClientRect().top >= bottom))
		current = null;
	// with no open row, the first row in sight: the list stays where it was left
	let rows = [...list.querySelectorAll('.row .open, .nav-item')].filter(r => r.getClientRects().length > 0);
	let first = rows.find(r => r.getBoundingClientRect().top >= top) || rows[0];
	let to = ! $('firstRun').hidden ? $('firstNew') : back || current || first || (phone.matches ? $('fabNew') : $('search'));
	if (to)
		to.focus({preventScroll: to === first});
}

// The sidebar: everything, the favourites, the one-time codes, the types and the folders, each with how many items it
// holds, as Bitwarden's sidebar has them. Wider than a phone the folders are a tree, as KeePassXC's groups are; below
// 1100 px the sidebar folds to a rail of icons, unless unfolded. On a phone it is the home screen: the favourites
// themselves at its top, as Bitwarden's app has them, and each folder a screen of its own, its folders in it first.
function renderNav() {
	let host = $('nav');
	let at = document.activeElement;
	let had = host.contains(at) ? at.dataset.nav || at.dataset.focus : null;
	host.textContent = '';
	let counts = navCounts();
	let small = phone.matches;
	let entry = (pick, icon, label, title) => {
		let count = counts.get(pick) || 0;
		return el('li', {}, [el('button', {type: 'button', class: 'nav-item', 'data-nav': pick, title: title || label,
			'aria-current': pick == nav && ! small ? 'page' : null, onclick: () => navTo(pick)}, [
			svg(icon), el('span', {class: 'nav-label', text: label}), count ? el('span', {class: 'count', text: count}) : null, svg('chevR', 'go')])]);
	};
	// a section folds by its heading, and stays folded on this device
	let section = (key, title, extra, body) => {
		let open = ! Layout.get('folded', []).includes(key);
		return el('div', {class: 'nav-section s-' + key + (open ? '' : ' folded')}, [
			el('div', {class: 'nav-head'}, [
				el('button', {type: 'button', class: 'fold', 'aria-expanded': String(open), 'data-focus': 'fold:' + key, onclick: () => {
					let folded = Layout.get('folded', []).filter(k => k != key);
					Layout.set('folded', open ? folded.concat([key]) : folded);
					renderNav();
				}}, [el('span', {text: title}), svg('chevD', 'chev')]),
				extra]),
			body]);
	};
	if (small) {
		let favourites = vault.items.filter(i => i.favorite).sort((a, b) => collator.compare(itemName(a), itemName(b)));
		if (favourites.length > 0)
			host.append(section('favourites', t('favourites'), null, el('ul', {class: 'favs'}, favourites.map(row))));
	}
	host.append(el('ul', {class: 'nav-list'}, [
		entry('all', 'grid', t('allItems')),
		small ? null : entry('favourites', 'star', t('favourites')),
		entry('codes', 'clock', t('oneTimeCodes')),
	]));
	// the types there are items of, and the one picked though it has none left
	let types = Types.LIST.filter(ty => counts.has('type:' + ty.type) || nav == 'type:' + ty.type)
		.map(ty => entry('type:' + ty.type, ty.icon, t('type_' + ty.key)));
	if (counts.has('other') || nav == 'other')
		types.push(entry('other', 'note', t('type_unknown')));
	if (types.length > 0)
		host.append(section('types', t('types'), null, el('ul', {class: 'nav-list'}, types)));
	// folded to a rail, the folders are a button that unfolds it, marked while a folder is shown; it goes to the tree,
	// or with no folders, or the tree folded, to New folder
	host.append(el('ul', {class: 'nav-list rail-only'}, [el('li', {}, [el('button', {type: 'button', class: 'nav-item', 'data-focus': 'unfold',
		title: t('folders'), 'aria-current': nav.startsWith('folder:') ? 'page' : null, onclick: () => {
			setRail(false);
			let to = [$('nav').querySelector('.tree [tabindex="0"]'), $('nav').querySelector('[data-focus="newFolder"]')].find(b => b && b.getClientRects().length > 0);
			if (to)
				to.focus();
		}}, [svg('tree'), el('span', {class: 'nav-label', text: t('folders')})])])]));
	let tree = folderTree();
	let make = button(t('newFolderTitle'), {icon: 'plus', iconOnly: true, cls: 'quiet small', focus: 'newFolder', onclick: () => folderAction(() => makeFolder(null))});
	if (foldersWaiting)
		busy(make, t('saving'), true);
	host.append(section('folders', t('folders'), make, el('div', {}, [
		small ? el('ul', {class: 'nav-list'}, tree.top.map(n => entry('folder:' + n.folder.id, 'folder', n.label, n.name))) : treeList(tree, counts),
		el('ul', {class: 'nav-list'}, [entry('none', 'folder', t('noFolder'))]),
	])));
	// an organisation's export groups items in collections rather than folders
	let collections = (vault.collections || []).filter(c => c != null && c.id != null)
		.sort((a, b) => collator.compare(String(a.name || ''), String(b.name || '')));
	if (collections.length > 0)
		host.append(section('collections', t('collections'), null, el('ul', {class: 'nav-list'},
			collections.map(c => entry('c:' + c.id, 'layers', String(c.name || ''))))));
	let again = had == null ? null : [...host.querySelectorAll('[data-nav], [data-focus]')].find(e => (e.dataset.nav || e.dataset.focus) === had);
	if (again && document.hasFocus()) {
		if (again.getAttribute('role') == 'treeitem')
			rove(again);
		again.focus({preventScroll: true});
	}
}

// the tree's own keyboard, as WAI-ARIA's tree view pattern has it: one Tab stop, the arrows to move, Right and Left to
// open and close, Enter to show a folder's items
function rove(to) {
	for (let r of to.parentNode.children)
		r.tabIndex = -1;
	to.tabIndex = 0;
}

function toggleFolder(li, open) {
	let id = li.dataset.nav.substring(7);
	if (open)
		openFolders.add(id);
	else
		openFolders.delete(id);
	renderNav();
}

// The folders as a tree's rows, each a level deeper than the one it is in, up to five levels of indent so a deep
// folder keeps room for its name; the one picked, or the first, takes the Tab stop. Only open folders' rows are drawn.
function treeList(tree, counts) {
	let ul = el('ul', {class: 'tree', role: 'tree', 'aria-label': t('folders')});
	let walk = (nodes, level) => nodes.forEach((n, i) => {
		let pick = 'folder:' + n.folder.id;
		let open = n.children.length > 0 && openFolders.has(String(n.folder.id));
		let count = counts.get(pick) || 0;
		ul.append(el('li', {role: 'treeitem', class: 'nav-item l' + Math.min(level - 1, 4), 'data-nav': pick, title: n.name, tabindex: '-1',
			'aria-level': level, 'aria-setsize': nodes.length, 'aria-posinset': i + 1,
			'aria-expanded': n.children.length > 0 ? String(open) : null, 'aria-selected': String(pick == nav)}, [
			el('span', {class: 'twist'}, n.children.length > 0 ? [svg('chevR')] : []),
			svg('folder'), el('span', {class: 'nav-label', text: n.label}), count ? el('span', {class: 'count', text: count}) : null]));
		if (open)
			walk(n.children, level + 1);
	});
	walk(tree.top, 1);
	let first = ul.querySelector('[aria-selected="true"]') || ul.firstChild;
	if (first)
		first.tabIndex = 0;
	ul.addEventListener('click', e => {
		let li = e.target.closest('[role="treeitem"]');
		if (li == null)
			return;
		if (e.target.closest('.twist') && li.hasAttribute('aria-expanded'))
			toggleFolder(li, li.getAttribute('aria-expanded') == 'false');
		else
			navTo(li.dataset.nav);
	});
	ul.addEventListener('keydown', e => {
		let li = e.target.closest('[role="treeitem"]');
		if (li == null || e.altKey || e.ctrlKey || e.metaKey)
			return;
		let rows = [...ul.children];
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
			navTo(li.dataset.nav);
		else if (e.key != 'Enter' && e.key != ' ')
			return;
		e.preventDefault();
	});
	return ul;
}

// a folder in a phone's list of a folder, above its items: a screen of its own, as KeePassDX opens its groups. A long
// name takes two lines, then …; the whole name is on its tooltip.
function folderRow(node, counts) {
	let pick = 'folder:' + node.folder.id;
	let count = counts.get(pick) || 0;
	return el('li', {class: 'row folder-row'}, [
		el('button', {type: 'button', class: 'open', title: node.name, onclick: () => navTo(pick)}, [
			el('span', {class: 'type'}, [svg('folder')]),
			el('span', {class: 'names'}, [el('span', {class: 'name two', text: node.label})]),
			count ? el('span', {class: 'count', text: count}) : null,
			svg('chevR', 'go'),
		]),
	]);
}

// over the list: what it shows, the folders a folder is in (each a way up), how many items, and their order
function renderListHead(count, tree) {
	let node = nav.startsWith('folder:') ? tree.of(nav.substring(7)) : null;
	let ty = nav.startsWith('type:') ? Types.byType(Number(nav.substring(5))) : null;
	let collection = nav.startsWith('c:') ? (vault.collections || []).find(c => c != null && String(c.id) == nav.substring(2)) : null;
	$('listTitle').textContent = node ? node.label : ty ? t('type_' + ty.key) : collection ? String(collection.name || '')
		: t({favourites: 'favourites', codes: 'oneTimeCodes', other: 'type_unknown', none: 'noFolder'}[nav] || 'allItems');
	let crumbs = $('crumbs');
	crumbs.textContent = '';
	let up = [];
	for (let n = node && node.parent; n != null; n = n.parent)
		up.unshift(n);
	// more than two folders up, the middle ones fold into …, named for screen readers and on its tooltip
	let middle = up.slice(1, -1);
	let shown = up.length > 2 ? [up[0], null, up[up.length - 1]] : up;
	for (let n of shown) {
		if (crumbs.firstChild)
			crumbs.append(el('span', {class: 'sep', 'aria-hidden': 'true', text: '›'}));
		crumbs.append(n == null
			? el('span', {class: 'more', title: middle.map(m => m.label).join(' › ')}, [el('span', {'aria-hidden': 'true', text: '…'}), el('span', {class: 'sr', text: middle.map(m => m.label).join(', ')})])
			: el('button', {type: 'button', class: 'crumb', title: n.name, text: n.label, onclick: () => navTo('folder:' + n.folder.id)}));
	}
	crumbs.hidden = up.length == 0;
	$('folderWrap').hidden = node == null;
	// the folder gone, its menu goes with it, or the next Back or Escape would only close it unseen
	if (node == null && ! $('folderMenu').hidden) {
		$('folderMenu').hidden = true;
		$('folderButton').setAttribute('aria-expanded', 'false');
	}
	$('listCount').textContent = t('itemCount', count);
	$('sort').value = Layout.get('sort') == 'changed' ? 'changed' : 'name';
}

function renderList() {
	// nothing to list before the vault is read: the search can be typed in while it loads
	if (vault == null)
		return;
	let ul = $('items');
	// the keyboard on a row's button stays on it, the row drawn again (a refresh, an import)
	let at = ul.contains(document.activeElement) ? document.activeElement : null;
	let atRow = at && at.closest('.row') ? at.closest('.row').dataset.id : null;
	let atOpen = at != null && at.classList.contains('open');
	ul.textContent = '';
	let items = shownItems();
	let tree = folderTree();
	renderListHead(items.length, tree);
	// a phone's list of a folder starts with the folders in it; searched, it holds only what is found
	let node = phone.matches && nav.startsWith('folder:') && query.trim() == '' ? tree.of(nav.substring(7)) : null;
	let folders = node ? node.children : [];
	if (folders.length > 0) {
		let counts = navCounts();
		ul.append(el('li', {class: 'sub-head', text: t('folders')}));
		for (let n of folders)
			ul.append(folderRow(n, counts));
		if (items.length > 0)
			ul.append(el('li', {class: 'sub-head', text: t('items')}));
	}
	for (let item of items)
		ul.append(row(item));
	if (items.length == 0 && folders.length == 0)
		ul.append(el('li', {class: 'none', text: t(vault.items.length == 0 ? 'firstTitle' : query.trim() ? 'noMatch' : 'emptyHere')}));
	let again = atRow == null ? null : [...ul.children].find(r => r.dataset.id === atRow);
	let to = again && (atOpen ? again.querySelector('.open') : again.querySelector('button.small') || again.querySelector('.open'));
	if (to && document.hasFocus())
		to.focus({preventScroll: true});
}

function row(item) {
	let ty = Types.of(item);
	let current = item.id == currentId;
	let copy = quickCopy(item);
	return el('li', {class: 'row' + (current ? ' current' : ''), 'data-id': item.id}, [
		// a long name or username is cut with …: the whole of both on the tooltip
		el('button', {type: 'button', class: 'open', 'aria-current': current ? 'true' : 'false', title: [itemName(item), subtitle(item)].filter(Boolean).join('\n'),
			onclick: () => openItem(item.id)}, [
			el('span', {class: 'type'}, [svg(ty.icon)]),
			el('span', {class: 'names'}, [el('span', {class: 'name', text: itemName(item)}), el('span', {class: 'sub', text: subtitle(item)})]),
			item.favorite ? svg('star', 'fav') : null,
			item.favorite ? el('span', {class: 'sr', text: t('favourite')}) : null,
		]),
		copy ? el('button', {type: 'button', class: 'small', 'aria-label': copy.label, onclick: copy.run}, [svg('copy'), el('span', {text: t('copy')})]) : null,
	]);
}

// which row is open, without drawing the list again: a long list takes a while to draw on a phone
function markCurrent() {
	for (let r of document.querySelectorAll('#items > .row, #nav .favs > .row')) {
		let current = r.dataset.id === currentId;
		r.classList.toggle('current', current);
		let open = r.querySelector('.open');
		if (open)
			open.setAttribute('aria-current', current ? 'true' : 'false');
	}
}

function renderDetail() {
	let host = $('detail');
	if (mode == 'edit' && draft != null) {
		if (shownDraft != draft) {
			shownDraft = draft;
			Editor.render(host, draft, vault.folders.filter(f => f != null && typeof f == 'object'), {save: () => saveDraft(false), cancel: () => leaveEdit(() => {}), remove: () => askDelete(draft.item)});
		}
		return;
	}
	let leaving = shownDraft != null;
	shownDraft = null;
	// the editor reads a pasted picture for a QR code; once it has gone, a paste is just a paste
	host.onpaste = null;
	let item = vault.items.find(i => i.id == currentId);
	// a button that redraws the view, such as Show or the star, keeps the keyboard where it was; the editor, left by
	// Save, Cancel or Escape, gives it to the item's Edit. Not when the keyboard has gone to the page around the app,
	// in sight without it; the redraw that hides what was shown once the app is out of sight keeps it
	let away = ! document.hasFocus() && document.visibilityState == 'visible';
	let focused = away ? null
		: host.contains(document.activeElement) ? (leaving ? 'edit' : document.activeElement.dataset.focus)
		: leaving && document.activeElement == document.body ? 'edit' : null;
	let named = () => focused ? [...host.querySelectorAll('[data-focus="' + CSS.escape(focused) + '"]')] : [];
	let nth = Math.max(0, named().indexOf(document.activeElement));
	host.textContent = '';
	if (item == null) {
		host.append(el('div', {class: 'empty-box'}, [
			el('span', {class: 'empty-mark'}, [svg('key')]),
			el('p', {text: t('pickItem')}),
		]));
		return;
	}
	host.append(viewItem(item));
	host.style.scrollPaddingBottom = '';
	if (leaving)
		host.scrollTop = 0;
	startTicker();
	let again = named()[nth] || named()[0];
	// where it was: the view is the same height, so it stays scrolled where the user left it
	if (again)
		again.focus({preventScroll: true});
}

function render() {
	if (vault == null)
		return;
	$('lockButton').hidden = ! Vault.isUnlocked();
	// a vault read after a failed first one, coming back into sight or by an import, takes the error's place
	$('loadError').hidden = true;
	// an open item deleted on another device closes: on a phone the list comes back, not an empty pane with no way out
	if (mode == 'view' && currentId != null && ! vault.items.some(i => i.id === currentId)) {
		currentId = null;
		// unless the back arrow or Escape has already left it: a second history.back() before the first lands closes the app
		if ($('app').className == 'show-detail')
			toList();
	}
	// folders left with no items in them are still shown, as Bitwarden shows them, so they can be managed
	let empty = vault.items.length == 0 && vault.folders.length == 0 && mode != 'edit';
	$('panes').hidden = empty;
	$('firstRun').hidden = ! empty;
	if (empty)
		return;
	if (navGone())
		nav = 'all';
	renderNav();
	renderList();
	renderDetail();
}

// ------------------------------------------------------------ the open item

const DOTS = '••••••••••';

function secretValue(key, value, label, mono, multiline) {
	let showing = revealed.has(key);
	let text = el('span', {class: 'text' + (showing ? '' : ' dots') + (mono && showing ? ' mono' : '') + (multiline && showing ? ' keybox' : ''),
		text: showing ? value : DOTS});
	let toggle = button(showing ? t('hide') : t('show'), {icon: showing ? 'eyeOff' : 'eye', iconOnly: true, cls: 'small quiet', focus: 'show:' + key, onclick: () => {
		if (revealed.has(key))
			revealed.delete(key);
		else
			revealed.add(key);
		renderDetail();
	}});
	let copy = button(t('copyNamed', label), {icon: 'copy', iconOnly: true, cls: 'small quiet', focus: 'copy:' + key, onclick: () => copyText(value, label)});
	return el('div', {class: 'val' + (multiline && showing ? ' block' : '')}, [text, toggle, copy]);
}

function plainValue(value, label, mono, multiline) {
	let copy = button(t('copyNamed', label), {icon: 'copy', iconOnly: true, cls: 'small quiet', focus: 'copy:' + label, onclick: () => copyText(value, label)});
	if (multiline)
		return el('div', {class: 'val block'}, [el('span', {class: 'text notebox' + (mono ? ' keybox' : ''), text: value}), copy]);
	return el('div', {class: 'val'}, [el('span', {class: 'text' + (mono ? ' mono' : ''), text: value}), copy]);
}

// a one-time code as it is now, with the seconds it has left; tick() keeps it current
const RING = 2 * Math.PI * 9;

function codeValue(code) {
	let node = el('div', {class: 'val', 'data-totp': ''}, [
		el('span', {class: 'code', text: '–––'}),
		(() => {
			let wrap = document.createElement('span');
			wrap.innerHTML = '<svg class="ring" viewBox="0 0 22 22" aria-hidden="true"><circle class="track" cx="11" cy="11" r="9"/><circle class="left" cx="11" cy="11" r="9" stroke-dasharray="' + RING.toFixed(2) + '"/></svg>';
			return wrap.firstChild;
		})(),
		el('span', {class: 'secs'}),
		button(t('copyNamed', t('oneTimeCode')), {icon: 'copy', iconOnly: true, cls: 'small quiet', focus: 'copy:totp',
			onclick: async () => copyText((await Totp.code(code, Date.now())).code, t('oneTimeCode'))}),
	]);
	node.totp = code;
	return node;
}

// a code in two halves, as authenticator apps show it: 482 913
function grouped(code) {
	if (code.length < 6)
		return code;
	let half = Math.floor(code.length / 2);
	return code.substring(0, half) + ' ' + code.substring(half);
}

let ticker = null;
async function tick() {
	let nodes = [...document.querySelectorAll('[data-totp]')];
	if (nodes.length == 0) {
		clearTimeout(ticker);
		ticker = null;
		return;
	}
	let now = Date.now();
	for (let node of nodes) {
		let r = await Totp.code(node.totp, now);
		node.querySelector('.code').textContent = grouped(r.code);
		node.querySelector('.left').setAttribute('stroke-dashoffset', (RING * (1 - r.left / r.period)).toFixed(2));
		node.querySelector('.secs').textContent = t('secondsLeft', r.left);
	}
}

function startTicker() {
	if (! document.querySelector('[data-totp]'))
		return;
	tick();
	// just after each turn of the clock's second, so the countdown and the code change when the second does
	let wait = () => 1005 - Date.now() % 1000;
	if (ticker == null)
		ticker = setTimeout(function next() {
			tick();
			if (ticker != null)
				ticker = setTimeout(next, wait());
		}, wait());
}

function viewField(label, children) {
	return el('div', {class: 'field'}, [el('span', {class: 'label', text: label})].concat(children));
}

// the fields of a type in the boxes Bitwarden's item view groups them in; a type not listed (a note, one unknown) has none
const GROUPS = {
	login: [['loginCredentials']],
	card: [['cardDetails']],
	identity: [['personalDetails', ['title', 'firstName', 'middleName', 'lastName', 'username', 'company']],
		['identification', ['ssn', 'passportNumber', 'licenseNumber']],
		['contactInfo', ['email', 'phone', 'address1', 'address2', 'address3', 'city', 'state', 'postalCode', 'country']]],
	sshKey: [['type_sshKey']],
};

function shownTypeValue(f, value) {
	if (f.kind == 'month' && /^\d+$/.test(String(value)))
		return String(value).padStart(2, '0');
	// a choice as the list shows it: a card's Other in the user's language
	let option = (f.options || []).find(o => o.value === String(value));
	return option ? option.label : String(value);
}

function linkedLabel(item, linkedId) {
	let link = Types.linkable(item).find(l => l.id == linkedId);
	return link ? t('f_' + Types.of(item).key + '_' + link.field) : String(linkedId);
}

function viewItem(item) {
	let ty = Types.of(item);
	let d = typeData(item);
	let inner = el('div', {class: 'detail-inner'});
	let chips = [el('span', {class: 'chip', text: t('type_' + ty.key)})];
	for (let id of item.collectionIds || []) {
		let c = (vault.collections || []).find(x => x != null && x.id == id);
		if (c)
			chips.push(el('span', {class: 'chip', text: c.name}));
	}
	if (item.archivedDate)
		chips.push(el('span', {class: 'chip warn', text: t('archived')}));
	// the folder it is in, and the folders that one is in, as the tree has them: the whole path, wrapped when long
	let node = item.folderId != null ? folderTree().of(String(item.folderId)) : null;
	let where = node == null ? null : el('p', {class: 'where', title: node.name}, [svg('folder'), el('span', {class: 'sr', text: t('folder') + ': '}),
		el('span', {}, folderPath(node).flatMap((part, i) => [i > 0 ? el('span', {class: 'sep', 'aria-hidden': 'true', text: ' › '}) : null, el('span', {text: part})]))]);
	let star = button(t('favourite'), {icon: 'star', iconOnly: true, cls: 'quiet star', pressed: !! item.favorite,
		focus: 'star', onclick: () => toggleFavourite(item.id)});
	if (starsSaving.has(item.id))
		busy(star, t('saving'), true);
	let edit = button(t('edit'), {icon: 'pencil', cls: 'edit', focus: 'edit', onclick: () => startEdit(item)});
	if (editsWaiting.has(item.id))
		busy(edit, t('saving'), true);
	// as Bitwarden's item view has it, beside Edit: not only inside the editor
	let remove = button(t('delete'), {icon: 'trash', iconOnly: true, cls: 'quiet danger', focus: 'delete', onclick: () => askDelete(item)});
	if (deleting.has(item.id))
		busy(remove, t('saving'), true);
	inner.append(el('div', {class: 'head'}, [
		button(t('backToList'), {icon: 'back', iconOnly: true, cls: 'quiet back', focus: 'back', onclick: () => {
			toList();
			renderList();
			focusInSight();
		}}),
		el('span', {class: 'type big'}, [svg(ty.icon)]),
		el('div', {class: 'titles'}, [el('h2', {text: itemName(item)}), where, el('div', {class: 'chips'}, chips)]),
		// together, so that where the name hasn't room beside them they go under it as one
		el('div', {class: 'tools'}, [star, remove, edit]),
	]));

	// each box under its heading, a field a row in it, its buttons at the row's end
	let groups = el('div', {class: 'groups'});
	let group = (title, rows) => {
		rows = rows.filter(r => r != null);
		if (rows.length > 0)
			groups.append(el('section', {class: 'group'}, [title ? el('h3', {text: title}) : null, el('div', {class: 'box'}, rows)]));
	};
	let label = name => t('f_' + ty.key + '_' + name);
	let typeRow = f => {
		let value = d[f.name];
		if (! hasValue(value))
			return null;
		let multiline = f.kind == 'multiline' || f.kind == 'secretMultiline';
		return viewField(label(f.name), [f.kind == 'secret' || f.kind == 'secretMultiline'
			? secretValue('t:' + f.name, String(value), label(f.name), f.mono, multiline)
			: plainValue(shownTypeValue(f, value), label(f.name), f.mono, multiline)]);
	};
	if (ty.key == 'unknown')
		group(null, [el('div', {class: 'notice'}, [svg('note'), el('span', {text: t('unknownKept')})])]);
	for (let [title, names] of GROUPS[ty.key] || []) {
		let rows = ty.fields.filter(f => names == null || names.includes(f.name)).map(typeRow);
		if (ty.key == 'login') {
			let code = codeOf(item);
			if (code != null)
				rows.push(viewField(t('oneTimeCode'), [codeValue(code)]));
			else if (hasValue(d.totp))
				// a key this app can't read is still the item's: kept, and shown as it is
				rows.push(viewField(t('totpKey'), [secretValue('totp', String(d.totp), t('totpKey'), true),
					el('span', {class: 'chip warn', text: t('totpUnreadable')})]));
			for (let pk of d.fido2Credentials || [])
				rows.push(el('div', {class: 'notice'}, [svg('fingerprint'), el('span', {text: t('passkeyKept', pk.rpId || '')})]));
		}
		group(t(title), rows);
	}
	if (ty.key == 'login') {
		// websites are shown as text to copy: an app can't open a link in a new tab
		let uris = (d.uris || []).filter(u => hasValue(u.uri));
		group(uris.length == 1 ? t('website') : t('websites'), uris.map(u => viewField(t('website'), [plainValue(u.uri, t('website'))])));
	}
	if (hasValue(item.notes))
		group(t('notes'), [el('div', {class: 'notes-text', text: item.notes})]);
	group(t('customFields'), (item.fields || []).map((f, i) => {
		let name = hasValue(f.name) ? f.name : t('unnamedField');
		let node;
		if (f.type == 1)
			node = secretValue('f:' + i, f.value || '', name);
		else if (f.type == 2)
			node = el('div', {class: 'val'}, [el('span', {class: 'text', text: f.value == 'true' ? t('yes') : t('no')})]);
		else if (f.type == 3)
			node = el('div', {class: 'val'}, [el('span', {class: 'text', text: t('linkedToField', linkedLabel(item, f.linkedId))})]);
		else if (hasValue(f.value))
			node = plainValue(f.value, name);
		else
			node = el('div', {class: 'val'}, [el('span', {class: 'text muted', text: '—'})]);
		return viewField(name, [node]);
	}));
	group(t('attachments'), (item.attachments || []).map(a => el('div', {class: 'attachment'}, [svg('paperclip'),
		el('span', {class: 'text', text: a.fileName, title: a.fileName}), el('span', {class: 'size', text: formatSize(a.size)}),
		button(t('saveToPeergos'), {icon: 'save', cls: 'small', focus: 'save:' + a.id, onclick: () => saveAttachment(item, a)})])));
	inner.append(groups);

	let foot = el('div', {class: 'foot'});
	if (item.creationDate)
		foot.append(el('span', {text: t('created', formatDate(item.creationDate))}));
	if (item.revisionDate)
		foot.append(el('span', {text: t('changed', formatDate(item.revisionDate))}));
	if (item.archivedDate)
		foot.append(el('span', {text: t('archivedOn', formatDate(item.archivedDate))}));
	let history = item.passwordHistory || [];
	if (history.length > 0)
		foot.append(button(t('earlierPasswords', history.length), {icon: 'history', cls: 'small', focus: 'history', onclick: () => showHistory(item)}));
	if (foot.firstChild)
		inner.append(el('section', {class: 'group'}, [el('h3', {text: t('itemHistory')}), foot]));
	return inner;
}

async function showHistory(item) {
	let shown = new Set();
	let list = el('ul', {class: 'history'});
	let draw = () => {
		let focused = list.contains(document.activeElement) ? document.activeElement.dataset.focus : null;
		list.textContent = '';
		(item.passwordHistory || []).forEach((h, i) => {
			let showing = shown.has(i);
			list.append(el('li', {}, [
				el('span', {class: 'when', text: formatDate(h.lastUsedDate)}),
				el('span', {class: 'text' + (showing ? ' mono' : ' dots'), text: showing ? h.password : DOTS}),
				button(showing ? t('hide') : t('show'), {icon: showing ? 'eyeOff' : 'eye', iconOnly: true, cls: 'quiet small', focus: 'h' + i, onclick: () => {
					showing ? shown.delete(i) : shown.add(i);
					draw();
				}}),
				button(t('copy'), {icon: 'copy', iconOnly: true, cls: 'quiet small', focus: 'hc' + i, onclick: () => copyText(h.password, t('earlierPassword'))}),
			]));
		});
		let again = focused ? list.querySelector('[data-focus="' + focused + '"]') : null;
		if (again)
			again.focus();
	};
	let hide = () => {
		shown.clear();
		draw();
	};
	draw();
	whenHidden.add(hide);
	await ask({title: t('earlierPasswordsTitle', itemName(item)), body: [list], actions: [null, {key: 'close', label: t('close'), cls: 'primary'}], cancel: 'close'});
	whenHidden.delete(hide);
}

// ------------------------------------------------------------ actions

function openItem(id) {
	let same = mode == 'view' && id === currentId;
	leaveEdit(() => {
		let other = currentId != id;
		if (other)
			revealed.clear();
		currentId = id;
		showDetail();
		// another item is shown from its top, not where the last one was left scrolled; on a phone, where the item is
		// a screen of its own, the same one opened again from the list too
		if (other || phone.matches)
			$('detail').scrollTop = 0;
		openStep();
		markCurrent();
		renderDetail();
		focusInSight();
	}, same);
}

async function startEdit(item) {
	// pressed again while it waits: it opens for this press, as if the user had not turned away meanwhile
	if (editsWaiting.has(item.id)) {
		editsWaiting.set(item.id, turns);
		return;
	}
	// A change of this device's still being saved, such as a star or an edit left while its save waits, is waited for, and
	// so is one started meanwhile (the star pressed while Edit waits): the edit starts from it, and isn't taken for one
	// made on another device when it is saved. Edit turns meanwhile, and keeps the keyboard.
	let edit = $('detail').querySelector('.head button.edit');
	editsWaiting.set(item.id, turns);
	if (edit)
		busy(edit, t('saving'), true);
	for (let q = null; q !== Vault.idle(); ) {
		q = Vault.idle();
		await q;
		await importDone;
		await savesOf.get(item.id);
	}
	let turn = editsWaiting.get(item.id);
	editsWaiting.delete(item.id);
	// the open item's Edit, if it is this item's: another's may be waiting too
	edit = $('detail').querySelector('.head button.edit.busy');
	if (edit && currentId === item.id)
		busy(edit, null, true);
	// unless the user has moved on meanwhile: to another item, a new one, Folders or Import (even if back on this item
	// since, or in a file chooser, which is no dialog), this edit already open, a dialog (the editor would open behind
	// it and take its keyboard), on a phone back to the list, where the editor would open out of sight, or this item's
	// Delete, still being written
	if (turns != turn || mode != 'view' || currentId !== item.id || dialogOpen || phone.matches && $('app').className != 'show-detail'
		|| deleting.has(item.id))
		return;
	item = Vault.get().items.find(i => i.id === item.id) || item;
	revealed.clear();
	draft = Editor.start(item, false);
	mode = 'edit';
	showDetail();
	render();
	// an Edit that waited takes the keyboard only where Edit left it: not from the search or the page around the app,
	// gone to meanwhile
	let name = $('e-name');
	let at = document.activeElement;
	if (name && document.hasFocus() && (at == null || at == document.body || $('detail').contains(at)))
		name.focus();
}

async function startNew() {
	// with no vault read yet there is nothing to draw the editor into (a save under way is told by leaveEdit)
	if (vault == null)
		return;
	// nor during an import, whose tally would open over the new item and take the keys typed into it
	if (importing) {
		notice(t('importing'), true);
		return;
	}
	// an editor with changes is asked about first, then the new item's type
	leaveEdit(async () => {
		let type = await askType();
		if (type == null)
			return;
		// the folder's own id, which an import may have kept as a number
		let folder = nav.startsWith('folder:') ? vault.folders.find(f => f != null && String(f.id) === nav.substring(7)) : null;
		revealed.clear();
		draft = Editor.start(Types.blank(type, folder ? folder.id : null), true);
		mode = 'edit';
		currentId = draft.item.id;
		showDetail();
		openStep();
		render();
		$('e-name').focus();
	});
}

// Leaves the editor, asking first when it holds changes, then does next
// how often the user has turned to something else (another item, New, Folders, Import): an Edit still waiting then
// doesn't open. One that stays on the item shown (its own row) isn't counted.
let turns = 0;
async function leaveEdit(next, stays) {
	// a save under way ends the edit itself: until it has, the editor stays, and what waits for it says why
	if (saving) {
		notice(t('saving'));
		return;
	}
	if (! stays)
		turns++;
	if (mode == 'edit' && draft != null && Editor.isDirty(draft)) {
		// Discard can't stop a save still waiting: that may still go through, and only what was changed since is lost
		let choice = await ask({title: t('discardTitle'), body: [p(t(draft.pending ? 'discardWaiting' : 'discardText'))],
			actions: [null, {key: 'keep', label: t('keepEditing')}, {key: 'discard', label: t('discard'), cls: 'danger-outline'}], cancel: 'keep'});
		if (choice != 'discard')
			return;
	}
	let leftNew = false;
	if (mode == 'edit') {
		let left = draft;
		let wasNew = leftNew = !! (draft && draft.isNew);
		mode = 'view';
		draft = null;
		if (wasNew) {
			currentId = null;
			// what the editor is left for, such as Import, may open a dialog before the step has gone
			toList(true);
		}
		render();
		// one whose save still waits is told of by that save, when it ends
		if (left && hasTries(left) && ! left.pending)
			giveUp(left);
	}
	next();
	// a new item left, and what came next (another item, say) not placing the keyboard: back on the New item that
	// started it. A dialog what came next opens takes it from there.
	let at = document.activeElement;
	if (leftNew && document.hasFocus() && (at == null || at == document.body || at.getClientRects().length == 0))
		(! $('firstRun').hidden ? $('firstNew') : phone.matches ? $('fabNew') : $('newButton')).focus();
}

// The edits left after a save reported as failed. One may have landed after all, when Peergos finished a write it had
// stopped answering for, perhaps once the network was back: the vault is read again when the edit is left, and when
// the app comes back into sight or online, so what landed is shown (the item isn't shown as it was, nor its next edit
// taken for one made on another device), and said. Once none of its writes can land any more, the files it put up
// that no item lists are deleted, as they would take up the user's space unseen.
let unsure = [];

// What the saves of one edit have come to, kept together and made here only. tried: each try, the item as it was sent;
// uploaded: the files the tries put up ({itemId, id}); unanswered: the versions the writes Peergos didn't answer were
// sent over; told: the try last said to be stored after all; line: its notice with Reopen, while that is shown; copyId:
// the id of its copy, once both were kept. An edit has one from its first save (saves), and a new one once a save has
// gone through; given up, that is what unsure holds. Files left with no edit to go with (a delete's, an import's, a
// save's leftovers) have one of no edit and no tries.
function saveRecord(edit, files = [], unanswered = []) {
	return {edit, tried: [], uploaded: new Map(files.map(f => [f.itemId + '/' + f.id, {itemId: f.itemId, id: f.id}])), unanswered,
		told: null, line: null, copyId: null};
}

// whether a save of the edit has been tried and not gone through
function hasTries(d) {
	return d.saves != null && d.saves.tried.length > 0;
}

function giveUp(left) {
	unsure.push(left.saves);
	readLanded();
}

// a record's line goes, and the record says so: what is answered later asks the record, not the page
function lineGone(rec) {
	noticeGone(rec.line);
	rec.line = null;
}

// whether the edit is still the one in the editor: asked after every wait and every dialog's answer by what works on an
// edit, which may have been left meanwhile, another there in its place
const inEditor = d => draft === d;

async function readLanded() {
	// offline, the read once the network is back looks
	if (Vault.offline())
		return;
	try {
		let now = await Vault.load(true);
		// the latest, whether or not a save of this device's landed: drawn at once, under a dialog too
		vault = now;
		redraw();
		tellLanded(now);
	} catch (e) {}
}

// What is shown drawn again for a write that ended after it gave back what it held, wherever the user is now: an editor
// opened meanwhile is left as it is, and a write holding the pane keeps it. The keyboard, if what had it went with the
// redraw, gets a place.
function redraw() {
	let had = document.activeElement;
	if (saving) {
		renderNav();
		renderList();
	} else
		render();
	if (had && had !== document.body && (! document.contains(had) || had.getClientRects().length == 0))
		focusInSight();
}

// What is stored now is looked over for each edit given up: a try of its found stored is told, and its files are
// swept once none of its writes can land any more; with that it is done with.
function tellLanded(now) {
	for (let rec of unsure.slice()) {
		let landed = now.items.find(i => rec.tried.includes(JSON.stringify(i)));
		if (landed != null)
			tellTry(rec, landed);
		if (sweep(rec, now))
			unsure.splice(unsure.indexOf(rec), 1);
	}
}

// A try of an edit found stored (landed) is told, once for each try: a reopened edit's later try that lands is told, as
// its first was. Its line goes with it if that try is as good as its last.
function tellTry(rec, landed) {
	let stored = JSON.stringify(landed), left = rec.edit;
	if (rec.told !== stored) {
		rec.told = stored;
		// the files the edit removed go, as a save's do
		if (landed.id === left.item.id)
			for (let a of left.removedAttachments)
				if (! (landed.attachments || []).some(x => x.id === a.id))
					Vault.deleteAttachment(landed.id, a.id).catch(() => {});
		notice(t('savedAfterAll', itemName(landed)));
	}
	// its last try landed, or an earlier one of the same edit (they differ only in the dates each save set): the notice
	// that it didn't go through, with Reopen, goes, and the keyboard on it gets a place. Not for what is stored only
	// looking like the last try, as an item put back as it was does: an earlier try may still land over it
	let undated = json => JSON.stringify(JSON.parse(json), (k, v) => ['creationDate', 'revisionDate', 'lastUsedDate'].includes(k) ? undefined : v);
	if (rec.line && undated(stored) == undated(rec.tried[rec.tried.length - 1])) {
		let had = rec.line.contains(document.activeElement);
		lineGone(rec);
		if (had)
			focusInSight();
	}
}

// Once no try of an edit can land any more, the files its tries put up that no item lists are deleted. Whether that
// was so: until then they are kept.
function sweep(rec, now) {
	let gone = Vault.unlisted([...rec.uploaded.values()], rec.unanswered, now);
	if (gone == null)
		return false;
	for (let f of gone) {
		Vault.deleteAttachment(f.itemId, f.id).catch(() => {});
		// reopened, the edit puts it up again under a new name, which a delete that lands late can't take
		for (let a of rec.edit ? rec.edit.addedAttachments : [])
			if (a.id === f.id)
				a.id = crypto.randomUUID();
	}
	return true;
}

// Reopen, on the notice that the save of an edit left while it waited didn't go through: the edit back in the editor as
// it was left, to be saved again. It is no longer given up, so the files it put up are its own again. One whose item
// has been deleted meanwhile comes back as a new item, under an id of its own, which no late delete of the old one's
// files can reach. Not while a save, an import, a dialog or the item's delete holds the app: the notice stays, and goes
// once the edit is back.
function reopen(d) {
	let rec = d.saves;
	if (saving || importing || dialogOpen || deleting.has(d.item.id))
		return;
	leaveEdit(() => {
		// asked "Discard your changes?" first, and a try found stored meanwhile: its line has gone, and it stays saved
		if (rec.line == null)
			return;
		if (unsure.includes(rec))
			unsure.splice(unsure.indexOf(rec), 1);
		lineGone(rec);
		// a folder made in the edit that the vault has one of the name of by now, made in Folders meanwhile: the edit is in
		// that one, and the name is offered, and stored, once. Not one a try of the edit has stored: that is the vault's own
		d.newFolders = d.newFolders.filter(f => {
			let named = vault.folders.some(x => x.id === f.id) ? null : vault.folders.find(x => x.name == f.name);
			if (named && d.item.folderId === f.id)
				d.item.folderId = named.id;
			return ! named;
		});
		if (! d.isNew && ! Vault.get().items.some(i => i.id === d.item.id)) {
			notice(t('reopenedAsNew', itemName(d.item)));
			d.isNew = true;
			d.item.id = crypto.randomUUID();
			delete d.item.attachments;
			d.removedAttachments = [];
		}
		revealed.clear();
		draft = d;
		mode = 'edit';
		currentId = d.item.id;
		showDetail();
		openStep();
		render();
		$('e-name').focus();
	});
}

// Bitwarden keeps a password's earlier values, newest first, and the earlier values of hidden fields as
// "name: value"; its import takes the first five
function recordHistory(before, after, now) {
	let history = [];
	if (Types.of(after).key == 'login') {
		let old = (before.login || {}).password;
		if (hasValue(old) && old != (after.login || {}).password)
			history.push({lastUsedDate: now, password: old});
	}
	// as Bitwarden does, a hidden field without a name has no history
	for (let f of before.fields || []) {
		if (f.type != 1 || ! hasValue(f.name) || ! hasValue(f.value))
			continue;
		let still = (after.fields || []).find(g => g.type == 1 && g.name == f.name);
		if (still == null || still.value != f.value)
			history.push({lastUsedDate: now, password: f.name + ': ' + f.value});
	}
	if (history.length > 0)
		after.passwordHistory = history.concat(after.passwordHistory || []);
}

// doc: the vault as read, the item changed in it; names: the names of the items stored, for a copy's
class ChangedElsewhere extends Error {
	constructor(doc, names) {
		super();
		this.doc = doc;
		this.names = names;
	}
}

// A save, a delete or a change to the folders that hasn't ended within this long gives back what it holds, so the user can
// go on, and goes on waiting as long as the vault's own writes wait; its end is told when it comes. Peergos may not be
// answering (its server down, or a network that doesn't reach it), or it may just be long: tried again after another
// device's saves, or a large file going up.
const SLOW = 20000;

// Holds the app for a save, a delete or a change to the folders, so nothing else is started meanwhile; pane: the open
// item or form too, which holds still. Not ended within SLOW, what is held is given back and slow() says so, while the
// write goes on waiting. Gives what the write calls at its end: it frees what is still held, and says whether it was.
function hold(pane, slow) {
	let held = true;
	let set = on => {
		held = saving = on;
		if (pane)
			$('detail').inert = on;
	};
	set(true);
	let timer = setTimeout(() => {
		set(false);
		slow();
	}, SLOW);
	return () => {
		clearTimeout(timer);
		let had = held;
		if (held)
			set(false);
		return had;
	};
}

// Saves the draft. asCopy saves it as a new item beside the one it was opened from.
async function saveDraft(asCopy) {
	// the edit in the editor now is the one saved, whatever is there once Peergos has answered (inEditor)
	let d = draft;
	// not while a dialog is open over the editor (Ctrl+S reaches here under one), nor without the editor's form
	if (saving || d == null || dialogOpen || ! $('e-save'))
		return;
	// nor while its last save still waits for Peergos: one at a time, so none is written twice or over a later one
	if (d.pending) {
		notice(t('saveWaiting'));
		return;
	}
	// nor while the item is still being deleted
	if (deleting.has(d.item.id)) {
		notice(t('deleteSlow', itemName(d.item)));
		return;
	}
	// nor while a file picked a moment ago is still being read: Save turns until it is, so none is left out, and a
	// press meanwhile is told why nothing happens
	if (Editor.reading(d)) {
		notice(t(Editor.readingWhat(d) == 'files' ? 'stillReading' : 'pictureStillReading'));
		return;
	}
	if (! Editor.validate(d, $('detail')))
		return;
	d.pending = true;
	let ended, of = d.item.id;
	let saves = Promise.all([savesOf.get(of), new Promise(resolve => ended = resolve)]);
	savesOf.set(of, saves);
	busy($('e-save'), t('saving'));
	// the form holds still while it is saved: what is typed meanwhile would not be in the save. That takes the keyboard,
	// which a save that fails, or is slow, gives back. Not ended within SLOW: the form is given back with the edit in it
	// to go on with, and that is said; the save goes on waiting, Save turning, and its end is told when it comes
	let typedIn = document.activeElement, slowSaid = null;
	let release = hold(true, () => {
		if ($('e-save')) {
			busy($('e-save'), null);
			Editor.saveTurns($('detail'), d);
		}
		giveBack();
		slowSaid = notice(t('saveSlow'));
	});
	// the save works on a copy, so one that fails leaves the draft as it was, to be saved again; what is changed once
	// the form is given back is for the next save
	let taken = JSON.stringify(d.item), added = d.addedAttachments.slice(), removed = d.removedAttachments.slice();
	let item = JSON.parse(taken);
	let now = new Date().toISOString();
	if (Types.of(item).key == 'login' && item.login.uris)
		item.login.uris = item.login.uris.filter(u => hasValue(u.uri));
	if (! d.isNew)
		recordHistory(d.before, item, now);
	item.revisionDate = now;
	// what this edit's saves have tried: one reported as failed may have landed, and is this device's own
	let rec = d.saves = d.saves || saveRecord(d);
	if (asCopy) {
		// a copy reported as failed may have landed: trying again writes that copy again, not a second one
		item.id = rec.copyId = rec.copyId || crypto.randomUUID();
		item.creationDate = now;
		item.name = d.copyName;
		// the files are kept under the original's id, so they stay the original's
		delete item.attachments;
	}
	// the files added in the editor are the item's (the copy's, when both are kept), listed once they are written; one
	// that couldn't be read has left the list
	if (added.length > 0)
		item.attachments = (item.attachments || []).concat(added.map(a => ({id: a.id, fileName: a.fileName, size: a.bytes.length})));
	let sent = JSON.stringify(item);
	rec.tried.push(sent);
	// as Bitwarden's server refuses an edit whose last known revision is out of date: what another device did to this
	// item since the edit began, a star or a delete included, isn't written over; nor, once a try of a new item's that was
	// reported as failed has landed, what another device did to it since. The conflict, or null.
	let conflict = doc => {
		let at = doc.items.findIndex(x => x.id === item.id);
		let stored = at >= 0 ? JSON.stringify(doc.items[at]) : null;
		if (asCopy || d.isNew && at < 0 || at >= 0 && (stored == JSON.stringify(d.before) || rec.tried.includes(stored)))
			return null;
		return new ChangedElsewhere(doc, doc.items.filter(x => x.id !== rec.copyId).map(x => x.name));
	};
	let uploaded = [];
	// the keyboard back where it was typed, else on Save; not when it has gone to the page around the app meanwhile
	let giveBack = () => {
		if (! document.hasFocus() || document.activeElement != document.body)
			return;
		if (typedIn && typedIn !== document.body && document.contains(typedIn) && typedIn.getClientRects().length > 0)
			typedIn.focus();
		if (document.activeElement == document.body && $('e-save'))
			$('e-save').focus();
	};
	// the save is over: the form free, if this save still held it, Save as the edit has it now, and the notice that it
	// is slow gone, as what came of it is told. Whether it held it.
	let end = () => {
		if (slowSaid)
			noticeGone(slowSaid);
		d.pending = false;
		ended();
		if (savesOf.get(of) === saves)
			savesOf.delete(of);
		let had = release();
		if (inEditor(d) && $('e-save')) {
			busy($('e-save'), null);
			Editor.saveTurns($('detail'), d);
		}
		return had;
	};
	try {
		// the files go up first, so the item never lists one that isn't there; asked about a conflict before they go,
		// so "Keep editing" doesn't send them again each time. One written by a save that then failed is written
		// again, under the same name, by the next; if the edit is given up, it goes once no try can land (sweep).
		if (added.length > 0) {
			if (Vault.offline())
				throw new Error(t('offline'));
			let early = conflict(await Vault.load(true));
			if (early)
				throw early;
		}
		for (let a of added) {
			rec.uploaded.set(item.id + '/' + a.id, {itemId: item.id, id: a.id});
			await Vault.writeAttachment(item.id, a.id, a.bytes);
			uploaded.push(a);
		}
		await Vault.change(doc => {
			let at = doc.items.findIndex(x => x.id === item.id);
			// a write reported as failed may have landed: on the retry this very save is what is stored
			if (at >= 0 && JSON.stringify(doc.items[at]) == sent)
				return;
			let late = conflict(doc);
			if (late)
				throw late;
			for (let f of d.newFolders)
				if (item.folderId == f.id && ! doc.folders.some(x => x.id == f.id)) {
					// one of its name made meanwhile, in Folders or on another device, is the one: the name is stored once.
					// The item as it is sent then is a try of its own, the one a retry or a late landing is known by
					let named = doc.folders.find(x => x.name == f.name);
					if (named == null)
						doc.folders.push(f);
					else {
						item.folderId = named.id;
						rec.tried.push(sent = JSON.stringify(item));
					}
				}
			if (at >= 0)
				doc.items[at] = item;
			else
				doc.items.push(item);
		});
	} catch (e) {
		let had = end();
		if (e.sentOver !== undefined)
			rec.unanswered.push(e.sentOver);
		// the files this try put up that nothing lists are let go, and get new names for the save the user chooses
		// next to write them under (the copy's id, for both kept): a delete that lands late can't take what that writes.
		// Not while an earlier try of this edit that Peergos didn't answer could still land and list them: as a given-up
		// edit's, they are kept, and go with the edit's other files once none can.
		let gone = e instanceof ChangedElsewhere
			&& Vault.unlisted(uploaded.map(a => ({itemId: item.id, id: a.id})), rec.unanswered, e.doc) || [];
		for (let a of uploaded)
			if (gone.some(f => f.id === a.id)) {
				Vault.deleteAttachment(item.id, a.id).catch(() => {});
				a.id = crypto.randomUUID();
			}
		// the item changed elsewhere goes by the name it had when the edit began; a new one, by the name it is saved under
		let changed = t('conflictTitle', itemName(d.isNew ? item : d.before));
		// the edit left while its save waited is given up, as one whose save failed is when it is left; that the save
		// didn't go through is said, as it would be had it gone through, and stays said, with Reopen to take the edit up
		// again, until that does: it went with the editor, and this may come minutes later, while the user is looking
		// elsewhere
		if (! inEditor(d)) {
			giveUp(d);
			rec.line = notice(t('earlierSaveFailed', itemName(item), e instanceof ChangedElsewhere ? changed : e.message), true,
				{label: t('reopen'), run: () => reopen(d)});
			return;
		}
		if (! (e instanceof ChangedElsewhere)) {
			notice(t('couldNotSave', e.message));
			if (had)
				giveBack();
			return;
		}
		let choice = await ask({title: changed, body: [p(t('conflictText'))], own: true,
			actions: [null, {key: 'edit', label: t('keepEditing')}, {key: 'both', label: t('keepBoth'), cls: 'primary'}], cancel: 'edit'});
		// asked behind "Discard your changes?", it is answered once this edit has gone, perhaps with another in the editor
		// (one reopened): nothing of this edit is left to keep, and that other one isn't saved in its place
		if (! inEditor(d))
			return;
		if (choice == 'both') {
			// under a name it can be told apart by, "Name (2)"; a copy of this edit that has landed already keeps its own
			d.copyName = Editor.copyName(d.item.name, e.names);
			await saveDraft(true);
		}
		// Save lost the keyboard while it was busy: it gets it back, to be pressed again once the edit is looked over
		else if ($('e-save') && document.hasFocus())
			$('e-save').focus();
		return;
	}
	let had = end();
	for (let a of removed)
		Vault.deleteAttachment(item.id, a.id).catch(() => {});
	vault = Vault.get();
	// the files earlier tries of this edit put up that this save doesn't list, such as one let go since, go too, unless
	// a try that went unanswered could still land: then they are looked at again with the edits given up, as this edit
	// may end before they can go
	for (let a of added)
		rec.uploaded.delete(item.id + '/' + a.id);
	let gone = Vault.unlisted([...rec.uploaded.values()], rec.unanswered, vault);
	if (gone != null)
		for (let f of gone)
			Vault.deleteAttachment(f.itemId, f.id).catch(() => {});
	else if (rec.uploaded.size > 0)
		unsure.push(saveRecord(null, [...rec.uploaded.values()], rec.unanswered));
	// its tries are behind it. Its copy's id stays (a copy reported as failed may have landed) until a copy is kept: that
	// goes on as the copy, the open item now, and kept again it is a copy of the copy
	d.saves = saveRecord(d);
	if (! asCopy)
		d.saves.copyId = rec.copyId;
	// Answered in time, the save ends: the item is shown, saved. Answered after the form was given back, that is said,
	// wherever the user is now: with nothing changed in the editor since, the save ends the same way (unless a dialog is
	// at work on the form); with the edit gone on, it goes on from what was saved.
	let same = (x, y) => x.length == y.length && x.every((a, i) => a === y[i]);
	if (! had)
		notice(t('savedAfterAll', itemName(item)));
	if (inEditor(d) && (had || JSON.stringify(d.item) == taken && same(d.addedAttachments, added) && same(d.removedAttachments, removed)
			&& ! Editor.reading(d) && ! dialogOpen)) {
		mode = 'view';
		draft = null;
		currentId = item.id;
		if (had)
			notice(t('saved'));
		render();
	} else if (inEditor(d)) {
		currentId = item.id;
		Editor.carryOn(d, item, JSON.parse(taken), added, removed, vault.folders);
		render();
	} else {
		// the edit left meanwhile
		redraw();
	}
	// and the edits given up before: no try of theirs can land over this save
	tellLanded(vault);
}

async function askDelete(item) {
	// a delete already under way is not asked for again: its end would close whatever was opened after the first
	if (saving) {
		notice(t('saving'));
		return;
	}
	// nor one still waiting after the pane was given back
	if (deleting.has(item.id)) {
		notice(t('deleteSlow', itemName(item)));
		return;
	}
	// nor from an editor whose save still waits for Peergos, whose end changes the form
	if (draft != null && draft.pending) {
		notice(t('saveWaiting'));
		return;
	}
	let choice = await ask({title: t('deleteTitle', itemName(item)), body: [p(t('deleteText'))],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'delete', label: t('delete'), cls: 'danger-outline'}], cancel: 'cancel'});
	if (choice != 'delete')
		return;
	// the attachments are the stored item's: from the editor, item is the draft, which may have let some go already
	let stored = null;
	// a delete under way ends the edit itself, as a save does: Back meanwhile doesn't ask about the changes, and the
	// form holds still. Not ended within SLOW, as a save: the pane is given back, Delete still turning, and the delete
	// goes on waiting; its end is told when it comes
	let release = hold(true, () => {
		refocus();
		notice(t('deleteSlow', itemName(item)));
	});
	// and nothing else opens until it is written, so its Delete turns meanwhile, as a star does
	deleting.add(item.id);
	let pressed = $('detail').querySelector('.head button.danger, .edit-actions button.danger');
	if (pressed)
		busy(pressed, t('saving'), true);
	// the Delete in sight, which a redraw meanwhile may have made anew, gets back the keyboard the inert pane took from
	// it: unless the keyboard has gone meanwhile to the page around the app
	let refocus = () => {
		let now = $('detail').querySelector('button.danger.busy');
		if (now && document.activeElement == document.body && document.hasFocus())
			now.focus();
		return now;
	};
	try {
		await Vault.change(doc => {
			// a retry after a write that landed finds the item gone already: what the first try found is kept
			stored = doc.items.find(x => x.id === item.id) || stored;
			doc.items = doc.items.filter(x => x.id !== item.id);
		});
	} catch (e) {
		notice(t('couldNotDelete', itemName(item), e.message));
		// one Peergos didn't answer may still be made: the item's files go once it has, as a given-up edit's do
		if (e.sentOver !== undefined)
			unsure.push(saveRecord(null, ((stored || item).attachments || []).map(a => ({itemId: item.id, id: a.id})), [e.sentOver]));
		return;
	} finally {
		release();
		deleting.delete(item.id);
		// this item's Delete, unless another item is open by now
		pressed = currentId === item.id ? refocus() : null;
		if (pressed)
			busy(pressed, null, true);
	}
	// and the files an edit of it removed, or put up for a save that didn't list them: nothing lists them any more
	let edited = draft && draft.item.id === item.id ? draft.removedAttachments.concat(draft.addedAttachments) : [];
	for (let a of ((stored || item).attachments || []).concat(edited))
		Vault.deleteAttachment(item.id, a.id).catch(() => {});
	// an edit of it whose saves failed is given up, as one left is: the files its tries put up that it no longer lists
	// (one let go since, or a copy's) go once none of those tries can land
	if (draft && draft.item.id === item.id && hasTries(draft))
		giveUp(draft);
	vault = Vault.get();
	notice(t('deleted', itemName(item)));
	// ended late, with another item open by now: that stays as it is
	if (currentId !== item.id) {
		redraw();
		return;
	}
	mode = 'view';
	draft = null;
	currentId = null;
	toList(true);
	// the keyboard, which the redraw takes, goes to the row now in the deleted one's place, or back to a row the user
	// has moved to meanwhile; an item the list's filter hides has no place in it: the keyboard goes to the first row in
	// sight, and the list stays where it is
	let rows = [...$('items').querySelectorAll('.row')];
	let at = rows.findIndex(r => r.dataset.id === item.id);
	let mine = document.activeElement.closest('#items .row');
	let top = $('items').getBoundingClientRect().top;
	let after = mine && mine != rows[at] ? mine : at < 0 ? rows.find(r => r.getBoundingClientRect().top >= top) : rows[at + 1] || rows[at - 1];
	render();
	let to = after && $('items').querySelector('.row[data-id="' + CSS.escape(after.dataset.id) + '"] .open');
	// not on a phone's home, which a favourite deleted goes back to: the list's rows are out of sight there
	if (to && to.getClientRects().length > 0 && document.activeElement == document.body && document.hasFocus())
		to.focus();
	// the last one deleted: the first-run screen's
	else
		focusInSight();
}

async function toggleFavourite(id) {
	// the star turns while its change is saved, which takes a while when Peergos can't reach its server; it keeps the
	// keyboard, and pressing it again meanwhile does nothing
	if (starsSaving.has(id))
		return;
	let favorite = ! vault.items.find(x => x.id == id).favorite;
	let star = $('detail').querySelector('.head button.star');
	starsSaving.add(id);
	if (star)
		busy(star, t('saving'), true);
	try {
		await Vault.change(doc => {
			let item = doc.items.find(x => x.id == id);
			if (item)
				item.favorite = favorite;
		});
	} catch (e) {
		starsSaving.delete(id);
		// the star in sight, which a redraw meanwhile may have made anew
		let now = $('detail').querySelector('.head button.star.busy');
		if (now && currentId === id)
			busy(now, null, true);
		notice(t('couldNotSave', e.message));
		return;
	}
	starsSaving.delete(id);
	vault = Vault.get();
	render();
}

// A folder made, renamed or deleted: from the sidebar's New folder, or the menu of the folder the list shows. Not
// during an import, nor while a change to the folders still waits to be written; an editor is left first, as opening
// another item leaves it.
function folderAction(run) {
	if (importing)
		notice(t('importing'), true);
	else if (foldersWaiting && ! saving)
		notice(t('foldersSlow'));
	else
		leaveEdit(run);
}

// the folder the list shows, as the tree has it
function shownFolder() {
	return nav.startsWith('folder:') && vault != null ? folderTree().of(nav.substring(7)) : null;
}

// A new folder, at the top or in another (parent, a tree's node): in another, its name is the other's, a slash, then its
// own, as Bitwarden nests folders. A write reported as failed may have landed: on the retry, or on making it again, the
// folder is there already. The other, deleted on another device meanwhile, is told, and nothing is made.
async function makeFolder(parent) {
	if (saving || vault == null)
		return;
	let name = await Editor.askFolderName(vault.folders.filter(f => f != null),
		parent ? {title: t('newFolderIn', parent.label), prefix: parent.name + '/'} : {});
	if (name == null)
		return;
	let made = {id: crypto.randomUUID(), name: name};
	if (parent)
		openFolders.add(String(parent.folder.id));
	await changeFolders(doc => {
		if (doc.folders.some(f => f != null && f.id === made.id))
			return;
		// in the other as it is named now: another device may have renamed it meanwhile
		let now = parent ? doc.folders.find(f => f != null && f.id === parent.folder.id && typeof f.name == 'string') : null;
		if (parent && now == null)
			throw new Error(t('folderChanged', parent.label));
		made.name = now ? now.name + name.substring(parent.name.length) : name;
		if (doc.folders.some(f => f != null && f.name === made.name))
			return;
		if (Types.utf8Length(made.name) > Types.LIMIT.short)
			throw new Error(t('tooLong', Types.LIMIT.short.toLocaleString(locale)));
		doc.folders.push(made);
	});
}

// A folder's own name changed, where it is; the folders in it take the new name along, so they stay in it. Which those
// are is read again from the folders written: one made in it on another device meanwhile goes along too. One renamed or
// deleted there in the meantime is left as that device left it, and the names are checked again on what is read: the
// rename is told as not made if another device took one of them, or made a folder in it that would get too long a name.
async function renameFolder(node) {
	if (saving || vault == null)
		return;
	let old = node.name;
	let prefix = old.substring(0, old.length - node.label.length);
	// the folders in it take what follows its name in theirs after the new name: none of those may be another's either
	let mine = new Set(), ends = [];
	let walk = n => {
		mine.add(n.folder);
		if (n !== node)
			ends.push(n.name.substring(old.length));
		n.children.forEach(walk);
	};
	walk(node);
	let name = await Editor.askFolderName(vault.folders.filter(f => f != null && ! mine.has(f)),
		{title: t('renameFolderTitle', node.label), action: t('rename'), value: node.label, prefix: prefix, inside: ends});
	if (name == null || name == old)
		return;
	await changeFolders(doc => {
		let now = folderTree(doc.folders).of(node.folder.id);
		// renamed already: a write reported as failed landed
		if (now != null && now.name === name)
			return;
		if (now == null || now.name !== old)
			throw new Error(t('folderChanged', node.label));
		let renamed = new Map();
		let take = n => {
			renamed.set(n.folder, name + n.name.substring(old.length));
			n.children.forEach(take);
		};
		take(now);
		for (let to of renamed.values()) {
			if (Types.utf8Length(to) > Types.LIMIT.short)
				throw new Error(t('tooLong', Types.LIMIT.short.toLocaleString(locale)));
			if (doc.folders.some(f => f != null && ! renamed.has(f) && f.name == to))
				throw new Error(to == name ? t('folderExists') : t('folderTwice', to));
		}
		for (let [f, to] of renamed)
			f.name = to;
	});
}

// A folder deleted: its items are kept, under No folder, and the folders in it stay, as Bitwarden keeps them. The list
// that showed it leaves it once the delete is asked for: a phone goes back a screen, as Back would; a wider screen shows
// the folder it was in.
async function deleteFolder(node) {
	if (saving || vault == null)
		return;
	let id = node.folder.id;
	let body = [p(t('deleteFolderText'))];
	if (node.children.length > 0)
		body.push(p(t('deleteFolderInside')));
	let choice = await ask({title: t('deleteFolderTitle', node.label), body: body,
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'delete', label: t('delete'), cls: 'danger-outline'}], cancel: 'cancel'});
	if (choice != 'delete')
		return;
	if (nav == 'folder:' + id) {
		if (phone.matches && history.state && history.state.passwordsList == nav) {
			history.back();
		} else {
			nav = node.parent ? 'folder:' + node.parent.folder.id : 'all';
			render();
			// the folder's menu button the dialog gave the keyboard back to is gone with it, in All items
			focusInSight();
		}
	}
	await changeFolders(doc => {
		doc.folders = doc.folders.filter(f => f == null || f.id !== id);
		for (let item of doc.items)
			if (item.folderId === id)
				item.folderId = null;
	});
}

// A change to the folders, written as an item's is: the vault is read again and only the change applied. Not ended within
// SLOW, as a save: the app is given back, Folders still turning, and the change goes on waiting; its end is told when it
// comes. Whether it ended in time.
async function changeFolders(change) {
	let release = hold(false, () => notice(t('foldersSlow')));
	foldersWaiting = true;
	// nothing opens until it is written, so New folder and the folder's menu turn meanwhile
	busy($('folderButton'), t('saving'), true);
	renderNav();
	let failed = await Vault.change(change).then(() => null, e => e);
	let held = release();
	if (failed) {
		notice(held ? t('couldNotSave', failed.message) : t('foldersNotSaved', failed.message));
		// one reported as failed may have landed: the folders shown are read again, as after a save, without holding the app
		// for a read Peergos may not answer
		readLanded();
	} else if (! held) {
		notice(t('foldersSaved'));
	}
	foldersWaiting = false;
	busy($('folderButton'), null, true);
	vault = Vault.get();
	redraw();
	return held;
}

// Peergos asks the user to confirm the name, and saves into the user's home folder: apps can't download. An older
// Peergos writes over a file of the same name there without asking, so every name proposed carries the time, to the
// second, as Bitwarden names its exports. Its service worker reads the name with decodeURI, which leaves # & ? and the
// like encoded, so those are proposed as _. Gives the name proposed, which is the one told; a save the user cancels, or
// Peergos refuses, is told as not saved and gives null.
async function saveToPeergos(name, bytes) {
	let proposed = name.replace(/[#$&+,/:;=?@\\]/g, '_');
	let r = await fetch(API + '/save/' + encodeURIComponent(proposed), {method: 'POST', body: bytes}).catch(() => null);
	if (r == null || ! r.ok) {
		notice(t('notSaved'));
		return null;
	}
	return proposed;
}

// the time to the second, for a file name: 2026-11-15-143205
function fileStamp() {
	let d = new Date(), two = n => String(n).padStart(2, '0');
	return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + '-' + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
}

// scan.pdf as scan 2026-11-15-143205.pdf, a.tar.gz as a 2026-11-15-143205.tar.gz. Peergos refuses a name that
// starts with a dot, so .env is offered as _env 2026-11-15-143205.
function stampedName(fileName) {
	fileName = fileName.replace(/^\./, '_');
	let tar = fileName.match(/\.tar\.[^.]+$/i);
	let dot = tar ? tar.index : fileName.lastIndexOf('.');
	return dot > 0 ? fileName.substring(0, dot) + ' ' + fileStamp() + fileName.substring(dot) : fileName + ' ' + fileStamp();
}

async function saveAttachment(item, a) {
	if (Vault.offline()) {
		notice(t('couldNotSave', t('offline')));
		return;
	}
	let bytes;
	try {
		bytes = await Vault.readAttachment(item.id, a.id, a.size);
	} catch (e) {
		notice(t('couldNotRead', a.fileName));
		return;
	}
	let saved = await saveToPeergos(stampedName(a.fileName), bytes);
	if (saved)
		notice(t('savedFile', saved));
}

// ------------------------------------------------------------ new item, import and export

function askType() {
	let chosen = 1;
	let tiles = el('div', {class: 'types', role: 'radiogroup', 'aria-label': t('itemType')});
	// a radio group: one Tab stop, and the arrow keys move between the types
	tiles.addEventListener('keydown', e => {
		let step = {ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1}[e.key];
		if (! step)
			return;
		e.preventDefault();
		let at = Types.LIST.findIndex(ty => ty.type == chosen);
		chosen = Types.LIST[(at + step + Types.LIST.length) % Types.LIST.length].type;
		draw();
		tiles.querySelector('[aria-checked="true"]').focus();
	});
	let draw = () => {
		tiles.textContent = '';
		for (let ty of Types.LIST)
			tiles.append(el('button', {type: 'button', class: 'tile', role: 'radio', 'aria-checked': String(ty.type == chosen),
				tabindex: ty.type == chosen ? '0' : '-1',
				onclick: () => {
					chosen = ty.type;
					draw();
					tiles.querySelector('[aria-checked="true"]').focus();
				},
				ondblclick: () => $('dialogActions').querySelector('[data-key="ok"]').click()}, [svg(ty.icon), el('span', {text: t('type_' + ty.key)})]));
	};
	draw();
	return ask({title: t('newItem'), body: [tiles], wide: true,
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'ok', label: t('continue'), cls: 'primary'}], cancel: 'cancel'})
		.then(key => key == 'ok' ? chosen : null);
}

function choice(name, value, checked, title, text) {
	let id = 'c-' + name + '-' + value;
	return el('label', {class: 'choice', for: id}, [
		el('input', {type: 'radio', name: name, id: id, value: value, checked: checked}),
		el('div', {}, [el('b', {text: title}), el('span', {text: text})]),
	]);
}

function chosen(name) {
	let e = document.querySelector('input[name="' + name + '"]:checked');
	return e ? e.value : null;
}

let importKind = null;

async function startImport() {
	// one at a time: files are listed only once written, so a second import meanwhile would add them again
	if (importing) {
		notice(t('importing'), true);
		return;
	}
	let body = [
		choice('import', 'bitwarden', true, t('importBitwarden'), t('importBitwardenText')),
		choice('import', 'csv', false, t('importCsv'), t('importCsvText')),
		choice('import', 'kdbx', false, t('importKdbx'), t('importKdbxText')),
		choice('import', 'codes', false, t('importCodes'), t('importCodesText')),
		p(t('importOnlyAdds')),
	];
	await ask({title: t('import'), body: body, actions: [null, {key: 'cancel', label: t('cancel')},
		{key: 'choose', label: t('chooseFile'), cls: 'primary', check: () => {
			// the file picker opens within the click, as browsers require
			importKind = chosen('import');
			let input = $('fileInput');
			input.value = '';
			input.accept = importKind == 'csv' ? '.csv,text/csv' : importKind == 'codes' ? '.txt,text/plain' : importKind == 'kdbx' ? '.kdbx'
				: '.json,.zip,application/json,application/zip';
			input.click();
			return true;
		}}], cancel: 'cancel'});
}

async function readImport(file) {
	// as long as the vault's own writes are given, for a file of its size
	let patience = 5 * 60000 + Math.ceil(file.size / 64);
	let buffer = await Promise.race([file.arrayBuffer().catch(() => {
			throw new Error(t('couldNotRead', file.name));
		}),
		new Promise((_, no) => setTimeout(() => no(new Error(t('couldNotRead', file.name))), patience))]);
	// a KeePass database, by its first bytes, whichever kind was chosen for it
	if (KeePass.isDb(new Uint8Array(buffer, 0, Math.min(12, buffer.byteLength)))) {
		let db = await askKdbxKey(buffer);
		return db && KeePass.read(db);
	}
	if (importKind == 'kdbx')
		throw new Error(t('notKdbx'));
	let head = new Uint8Array(buffer, 0, Math.min(4, buffer.byteLength));
	let isZip = head.length == 4 && head[0] == 0x50 && head[1] == 0x4b && head[2] == 3 && head[3] == 4;
	if (isZip)
		return Formats.readBitwardenZip(buffer);
	let text = Formats.utf8(new Uint8Array(buffer));
	if (importKind == 'codes')
		return Formats.readCodesList(text);
	if (importKind == 'csv')
		return Formats.readCsvFile(text);
	// a password-protected Bitwarden export is opened first, with its file password
	if (text.includes('"passwordProtected"')) {
		let doc = null;
		try {
			doc = JSON.parse(text.charCodeAt(0) == 0xfeff ? text.substring(1) : text);
		} catch (e) {}
		if (Protected.isProtected(doc)) {
			if (Protected.kdf(doc) == null)
				throw new Error(t('protectedUnsupported'));
			text = await askFilePassword(doc);
			if (text == null)
				return null;
		}
	}
	return Formats.readBitwardenJson(text);
}

// The file password, asked for as Bitwarden asks for it. It is tried before the dialog closes, so a wrong one can be
// typed again. Resolves with the export's plain text, or null if the user cancels.
async function askFilePassword(doc) {
	let box = el('input', {id: 'filePassword', type: 'password', autocomplete: 'off'});
	let message = el('p', {class: 'hint bad', hidden: true});
	let say = text => {
		message.textContent = text || '';
		message.hidden = text == null;
	};
	box.addEventListener('keydown', e => {
		if (e.key == 'Enter') {
			e.preventDefault();
			$('dialogActions').querySelector('[data-key="import"]').click();
		}
	});
	let text = null;
	let key = await ask({title: t('protectedTitle'), body: [p(t('protectedText')),
			el('div', {class: 'field'}, [el('label', {class: 'label', for: 'filePassword', text: t('filePassword')}), box, message])],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'import', label: t('import'), cls: 'primary', check: async () => {
			if (box.value == '') {
				say(t('required'));
				return false;
			}
			// the key takes a moment to make, longer on a phone
			let go = $('dialogActions').querySelector('[data-key="import"]');
			busy(go, t('importing'));
			say(null);
			try {
				text = await Protected.open(doc, box.value);
				if (text == null)
					say(t('wrongFilePassword'));
			} catch (e) {
				text = null;
				say(e.message);
			} finally {
				busy(go, null);
			}
			// the button lost the keyboard while it was disabled: it goes back to the password, to be typed again
			if (text == null && document.hasFocus()) {
				box.focus();
				box.select();
			}
			return text != null;
		}}],
		cancel: 'cancel', focus: '#filePassword'});
	return key == 'import' ? text : null;
}

// The database's password, and its key file if it has one, asked for as KeePassXC asks for them. They are tried before
// the dialog closes, so a wrong one can be typed again. Resolves with the opened database, or null if the user cancels.
async function askKdbxKey(buffer) {
	KeePass.check(new Uint8Array(buffer));
	let box = el('input', {id: 'kdbxPassword', type: 'password', autocomplete: 'off'});
	let message = el('p', {class: 'hint bad', hidden: true});
	let say = text => {
		message.textContent = text || '';
		message.hidden = text == null;
	};
	box.addEventListener('keydown', e => {
		if (e.key == 'Enter') {
			e.preventDefault();
			$('dialogActions').querySelector('[data-key="import"]').click();
		}
	});
	let keyFile = null, keyRead = Promise.resolve();
	let picker = el('input', {type: 'file', hidden: true, onchange: e => {
		let file = e.target.files[0];
		if (file)
			keyRead = file.arrayBuffer().then(b => keyFile = {name: file.name, bytes: new Uint8Array(b)}, () => say(t('couldNotRead', file.name))).then(drawKey);
	}});
	let keyRow = el('div', {class: 'attachment'});
	let drawKey = () => {
		// the keyboard stays in the row drawn again, on its first button, as when a key file is chosen or removed
		let had = keyRow.contains(document.activeElement);
		keyRow.textContent = '';
		keyRow.append(svg('key'), el('span', {class: 'text' + (keyFile ? '' : ' hint'), text: keyFile ? keyFile.name : t('keyFileIfAny')}));
		if (keyFile)
			keyRow.append(button(t('removeNamed', keyFile.name), {icon: 'trash', iconOnly: true, cls: 'quiet', onclick: () => {
				keyFile = null;
				drawKey();
			}}));
		keyRow.append(button(t('chooseFile'), {cls: 'small', onclick: () => {
			picker.value = '';
			picker.click();
		}}));
		if (had && document.hasFocus())
			keyRow.querySelector('button').focus();
	};
	drawKey();
	let db = null;
	let key = await ask({title: t('kdbxTitle'), body: [p(t('kdbxText')),
			el('div', {class: 'field'}, [el('label', {class: 'label', for: 'kdbxPassword', text: t('f_login_password')}), box]),
			el('div', {class: 'field'}, [el('span', {class: 'label', text: t('keyFile')}), keyRow, picker, message])],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'import', label: t('import'), cls: 'primary', check: async () => {
			// the key takes a moment to make, longer on a phone; a key file still being read is waited for first
			let go = $('dialogActions').querySelector('[data-key="import"]');
			busy(go, t('importing'));
			await keyRead;
			say(null);
			try {
				db = await KeePass.open(buffer, box.value, keyFile && keyFile.bytes);
				if (db == null)
					say(t('kdbxWrongKey'));
			} catch (e) {
				db = null;
				say(e.message);
			} finally {
				busy(go, null);
			}
			if (db == null && document.hasFocus()) {
				box.focus();
				box.select();
			}
			return db != null;
		}}],
		cancel: 'cancel', focus: '#kdbxPassword'});
	return key == 'import' ? db : null;
}

async function importFile(file) {
	// from the read on, which takes a while for a large file: another import is refused meanwhile, and an Edit waits
	importing = true;
	let finished;
	importDone = new Promise(resolve => finished = resolve);
	let incoming, failure = null;
	try {
		incoming = await readImport(file);
		if (incoming != null && incoming.items.length == 0 && incoming.folders.length == 0)
			failure = incoming.migration ? t('migrationLines', incoming.migration) : incoming.unreadable ? t('noCodesInList') : t('nothingToImport');
	} catch (e) {
		failure = e.message;
	}
	if (incoming == null || failure != null) {
		importing = false;
		// an Importing… given meanwhile to an Import pressed again
		endNotice(t('importing'));
		if (failure != null)
			await ask({title: t('importFailed'), body: [p(failure)], own: true, actions: [null, {key: 'ok', label: t('close'), cls: 'primary'}], cancel: 'ok'});
		finished();
		// what another device saved, which coming back into sight or online during the read didn't read in
		refresh();
		return;
	}
	// until the tally: the attachments go up after the vault, which can take a while
	notice(t('importing'), true);
	let result, tried = null;
	try {
		result = await Vault.change(doc => {
			// a write reported as failed may have landed: on the retry this very import is what is stored, and what it
			// did stands, its attachments still to be written
			if (tried != null && JSON.stringify(doc) == tried.vault)
				return tried.result;
			let done = Formats.addToVault(doc, incoming);
			tried = {vault: JSON.stringify(doc), result: done};
			return done;
		});
	} catch (e) {
		importing = false;
		endNotice(t('importing'));
		// not a passing notice: a write the network cut off may still have landed, so the way on is the same file
		// again, which adds only what isn't here yet
		await ask({title: t('importFailed'), body: [p(t('couldNotSave', e.message)), p(t('importAgainToFinish'))], own: true,
			actions: [null, {key: 'ok', label: t('close'), cls: 'primary'}], cancel: 'ok'});
		finished();
		refresh();
		return;
	}
	// the files go up once their items are saved, and are listed on their items once written. One of the same name
	// and size as files its item has is written only if none of them has its bytes.
	let written = [], failed = [], listed = [];
	for (let a of result.attachments) {
		try {
			let here = false;
			for (let id of a.check || []) {
				let stored = await Vault.readAttachment(a.itemId, id, a.bytes.length).catch(() => null);
				if (stored != null && Formats.sameBytes(stored, a.bytes)) {
					here = true;
					break;
				}
			}
			if (here)
				continue;
			await Vault.writeAttachment(a.itemId, a.id, a.bytes);
			written.push(a);
		} catch (e) {
			failed.push(a);
		}
	}
	if (written.length > 0) {
		try {
			listed = await Vault.change(doc => Formats.listAttachments(doc, written));
			// a file whose item was deleted meanwhile goes too: nothing lists it, so nothing would ever delete it
			for (let a of written)
				if (! listed.includes(a))
					Vault.deleteAttachment(a.itemId, a.id).catch(() => {});
		} catch (e) {
			// written but not listed: not attached, as far as anyone can see. The files go as a given-up edit's do, once
			// the listing can't land, rather than take up the user's space unseen
			failed = failed.concat(written);
			unsure.push(saveRecord(null, written, e.sentOver === undefined ? [] : [e.sentOver]));
			readLanded();
		}
	}
	importing = false;
	vault = Vault.get();
	render();
	endNotice(t('importing'));
	let tally = el('div', {class: 'tally'}, [
		el('span', {text: t('tallyAdded')}), el('b', {text: String(result.added)}),
		el('span', {text: t('tallySkipped')}), el('b', {text: String(result.skipped)}),
		el('span', {text: t('tallyFolders')}), el('b', {text: String(result.folders)}),
		el('span', {text: t('tallyAttachments')}), el('b', {text: String(listed.length)}),
	]);
	let body = [tally];
	if (result.unmatched > 0)
		body.push(p(t('unmatchedExplain', result.unmatched, t('unmatchedName'))));
	if (failed.length > 0) {
		// which ones, and how to get them: the same file again adds what is missing and nothing twice
		body.push(p(t('attachmentsFailed', failed.length)));
		body.push(namesList(failed.map(a => {
			let item = vault.items.find(i => i.id == a.itemId);
			return item ? t('fileOfItem', a.fileName, itemName(item)) : a.fileName;
		})));
		body.push(p(t('importAgainForFiles')));
	}
	if (incoming.missing.length > 0) {
		body.push(p(t('zipMissing', incoming.missing.length)));
		body.push(namesList(incoming.missing));
	}
	if (incoming.unreadable)
		body.push(p(t('linesNotRead', incoming.unreadable)));
	if (incoming.migration)
		body.push(p(t('migrationLines', incoming.migration)));
	if (incoming.extraCells)
		body.push(p(t('csvExtraCells', incoming.extraCells)));
	if (incoming.dropped) {
		body.push(p(t('itemsNotRead', incoming.dropped)));
		if (incoming.droppedNames.length > 0)
			body.push(namesList(incoming.droppedNames));
	}
	if (incoming.recycled)
		body.push(p(t('kdbxRecycled', incoming.recycled)));
	if (incoming.lost)
		body.push(p(t('kdbxLost', incoming.lost)));
	await ask({title: t('importDone'), body: body, own: true, actions: [null, {key: 'ok', label: t('close'), cls: 'primary'}], cancel: 'ok'});
	// the first import's Import, which opened it, has gone with the first-run screen
	focusInSight();
	// an Edit pressed meanwhile opens once the tally is closed, not under it
	finished();
}

async function startExport() {
	let withFiles = vault.items.some(i => (i.attachments || []).length > 0);
	// the .json holds no files: said in its own words when there are some, so it isn't taken for a whole backup
	let body = [withFiles ? choice('export', 'json', true, t('exportJsonNoFiles'), t('exportJsonNoFilesText'))
		: choice('export', 'json', true, t('exportJson'), t('exportJsonText'))];
	if (withFiles)
		body.push(choice('export', 'zip', false, t('exportZip'), t('exportZipText')));
	let notInKdbx = KeePass.leftOut(vault).length;
	body.push(choice('export', 'kdbx', false, t('exportKdbx'), t('exportKdbxText') + (notInKdbx ? ' ' + t('kdbxLeavesOut', notInKdbx) : '')));
	if (Formats.codesList(vault) != '') {
		let left = Formats.codesLeftOut(vault).length;
		body.push(choice('export', 'codes', false, t('exportCodes'), t('exportCodesText') + (left ? ' ' + t('codesLeftOut', left) : '')));
	}
	// what Bitwarden would refuse or cut, before the file is relied on to move there
	let problems = Formats.bitwardenProblems(vault);
	let tooLong = problems.tooLong.map(itemName).concat(problems.longFolders.map(f => f.name));
	if (tooLong.length > 0)
		body.push(el('div', {class: 'note-box'}, [p(t('bitwardenTooLong', tooLong.length)), namesList(tooLong)]));
	if (problems.noPrivateKey.length > 0)
		body.push(el('div', {class: 'note-box'}, [p(t('bitwardenNoKey', problems.noPrivateKey.length)), namesList(problems.noPrivateKey.map(itemName))]));
	if (problems.longHistory.length > 0)
		body.push(el('div', {class: 'note-box'}, [p(t('bitwardenHistory', problems.longHistory.length))]));
	// KeePassXC's reader knows logins, cards and identities: of the rest it keeps the name, notes and custom fields
	let notForKeePassXC = vault.items.filter(i => ['sshKey', 'unknown'].includes(Types.of(i).key)).length;
	if (notForKeePassXC > 0)
		body.push(el('div', {class: 'note-box'}, [p(t('keepassLeavesOut', notForKeePassXC))]));
	// nor does it read Bitwarden's steam:// keys
	let steamForKeePassXC = vault.items.filter(i => i.login && /^steam:\/\//i.test(i.login.totp || '')).length;
	if (steamForKeePassXC > 0)
		body.push(el('div', {class: 'note-box'}, [p(t('keepassSteam', steamForKeePassXC))]));
	body.push(el('div', {class: 'warn-box'}, [svg('alert'), el('span', {text: t('exportWarning')})]));
	// what is said about Bitwarden's .json, and that the file isn't encrypted, isn't so of a .kdbx
	let aboutJson = body.filter(e => e.matches('.note-box, .warn-box'));
	for (let input of body.map(e => e.querySelector('input[name="export"]')).filter(Boolean))
		input.addEventListener('change', () => aboutJson.forEach(e => e.hidden = chosen('export') == 'kdbx'));
	body.push(p(t('exportWhere')));
	let kind = null;
	let key = await ask({title: t('export'), body: body, actions: [null, {key: 'cancel', label: t('cancel')},
		{key: 'save', label: t('saveToPeergos'), cls: 'primary', check: () => {
			kind = chosen('export');
			return true;
		}}], cancel: 'cancel'});
	if (key != 'save')
		return;
	if (Vault.offline()) {
		notice(t('exportFailed', t('offline')));
		return;
	}
	if (Vault.isOn() && ! await confirmMasterPassword())
		return;
	let password = kind == 'kdbx' ? await askNewKdbxPassword() : null;
	if (kind == 'kdbx' && password == null)
		return;
	let stamp = fileStamp();
	exporting = true;
	try {
		// the vault as it is now, with what another device saved since it was read
		notice(t('loading'), true);
		let now = await Vault.load(true);
		// shown too, as a refresh shows it: not under an editor, whose draft would be drawn again
		if (mode == 'view') {
			vault = now;
			render();
		}
		let bytes, name, skipped = [];
		if (kind == 'zip') {
			// the attachments are read first, which can take a while
			let zip = await Formats.bitwardenZip(now, Vault.readAttachment);
			bytes = zip.bytes;
			skipped = zip.skipped;
			name = 'passwords-' + stamp + '.zip';
		} else if (kind == 'kdbx') {
			let db = await KeePass.write(now, password, Vault.readAttachment);
			bytes = db.bytes;
			skipped = db.skipped;
			name = 'passwords-' + stamp + '.kdbx';
		} else if (kind == 'codes') {
			bytes = new TextEncoder().encode(Formats.codesList(now));
			name = 'passwords-codes-' + stamp + '.txt';
		} else {
			bytes = new TextEncoder().encode(Formats.bitwardenJson(now));
			name = 'passwords-' + stamp + '.json';
		}
		endNotice(t('loading'));
		let saved = await saveToPeergos(name, bytes);
		exporting = false;
		if (saved == null)
			return;
		if (skipped.length == 0) {
			notice(t('savedFile', saved));
			return;
		}
		// which files the .zip is without, by name: each can be saved on its own from its item, or the export tried again
		await ask({title: t('savedFile', saved), own: true, body: [p(t(kind == 'kdbx' ? 'kdbxSkipped' : 'exportSkipped', skipped.length)),
				namesList(skipped.map(s => t('fileOfItem', s.fileName, itemName(s.item))))],
			actions: [null, {key: 'ok', label: t('close'), cls: 'primary'}], cancel: 'ok'});
	} catch (e) {
		notice(t('exportFailed', e.message));
	} finally {
		exporting = false;
	}
}

// The password a .kdbx is locked with, typed twice as KeePassXC asks for a new one. Null if the user cancels.
async function askNewKdbxPassword() {
	let box = el('input', {id: 'kdbxNew', type: 'password', autocomplete: 'new-password'});
	let again = el('input', {id: 'kdbxAgain', type: 'password', autocomplete: 'new-password'});
	let message = el('p', {class: 'hint bad', hidden: true});
	for (let input of [box, again])
		input.addEventListener('keydown', e => {
			if (e.key == 'Enter') {
				e.preventDefault();
				$('dialogActions').querySelector('[data-key="save"]').click();
			}
		});
	let key = await ask({title: t('kdbxExportTitle'), body: [p(t('kdbxExportText')),
			el('div', {class: 'field'}, [el('label', {class: 'label', for: 'kdbxNew', text: t('f_login_password')}), box]),
			el('div', {class: 'field'}, [el('label', {class: 'label', for: 'kdbxAgain', text: t('confirmPassword')}), again, message])],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'save', label: t('saveToPeergos'), cls: 'primary', check: () => {
			let problem = box.value == '' ? t('required') : box.value != again.value ? t('passwordsDiffer') : null;
			message.textContent = problem || '';
			message.hidden = problem == null;
			if (problem && document.hasFocus())
				(box.value == '' ? box : again).focus();
			return problem == null;
		}}],
		cancel: 'cancel', focus: '#kdbxNew'});
	return key == 'save' ? box.value : null;
}

// ------------------------------------------------------------ the master password

// How long the app may stand unused before it locks, on this device, as Bitwarden's web vault has it: 15 minutes unless
// another time is chosen, or only when the app is closed or reloaded. Closing or reloading always locks it: the vault
// key is only ever in this page's memory.
const LOCK_AFTER = [1, 5, 15, 30, 60, 240, 'refresh'];

function lockAfter() {
	let v = Layout.get('lockAfter');
	return LOCK_AFTER.includes(v) ? v : 15;
}

function lockLabel(v) {
	return v == 'refresh' ? t('lockOnRefresh') : v < 60 ? t('lockMinutes', v) : t('lockHours', v / 60);
}

let lastUsed = Date.now();
for (let type of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'input'])
	window.addEventListener(type, () => lastUsed = Date.now(), {capture: true, passive: true});

function idleTooLong() {
	let after = lockAfter();
	// not while the master password is being turned on, changed or off: that waits for it
	return Vault.isUnlocked() && ! changingLock && after != 'refresh' && Date.now() - lastUsed >= after * 60000;
}

// Locking reloads the app, as Bitwarden's web vault does: nothing read while it was unlocked stays in memory, not the
// vault, an edit, a dialog or a failed save kept to be reopened. What is being saved (attachments too), imported or
// exported is finished first, and attachments being encrypted or decrypted stop after the one under way, with the
// vault out of sight and reach meanwhile, only the line saying how far it has got shown; an edit not saved is lost, as
// in Bitwarden, unless the lock was asked for, when it is asked about as leaving it is.
let locking = false;
async function lockNow() {
	if (locking || ! Vault.isOn())
		return;
	locking = true;
	$('app').dataset.locking = '';
	$('app').inert = true;
	let line = null;
	while (saving || savesOf.size > 0 || importing || exporting || changingLock || passesUnderWay > 0) {
		// back in sight if another notice took its place, such as a slow save's
		if (line == null || ! line.isConnected)
			line = notice(t('locking'), true);
		// a question the work waits on, such as an import's file password, is answered as its Cancel would be: it
		// can't be reached now (not one about a master password change under way, whose Cancel does nothing). Sent to
		// the dialog, so it goes no further than the dialog's own Escape
		if (dialogOpen)
			$('dialogBox').dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
		await Vault.idle();
		await new Promise(resolve => setTimeout(resolve, 200));
	}
	await Vault.idle();
	// turned off meanwhile, here or on another device
	if (! Vault.isOn()) {
		locking = false;
		delete $('app').dataset.locking;
		$('app').inert = false;
		if (line)
			noticeGone(line);
		return;
	}
	Vault.lock();
	// not left in sight while the reload starts
	document.body.style.visibility = 'hidden';
	location.reload();
}

setInterval(() => {
	if (idleTooLong())
		lockNow();
}, 10000);

function showLocked() {
	vault = null;
	$('app').dataset.locked = '';
	for (let id of ['panes', 'firstRun', 'loadError', 'loading'])
		$(id).hidden = true;
	$('lockScreen').hidden = false;
	if (document.hasFocus())
		$('unlockPassword').focus();
}

$('unlockPassword').parentNode.insertBefore(peek($('unlockPassword')), $('unlockError'));
$('lockScreen').addEventListener('submit', async e => {
	e.preventDefault();
	let box = $('unlockPassword'), go = $('unlockButton'), say = hintLine($('unlockError')).say;
	if (go.disabled)
		return;
	if (box.value == '') {
		say(t('required'));
		return;
	}
	say(null);
	// the key takes a moment to make, longer on a phone
	busy(go, t('unlocking'));
	let opened = false;
	try {
		opened = await Vault.unlock(box.value);
		if (! opened)
			say(t('wrongMasterPassword'));
	} catch (err) {
		say(err.message);
	} finally {
		busy(go, null);
	}
	if (! opened) {
		if (document.hasFocus()) {
			box.focus();
			box.select();
		}
		return;
	}
	box.value = '';
	$('lockScreen').hidden = true;
	delete $('app').dataset.locked;
	lastUsed = Date.now();
	start();
});

// While the master password is being turned on, changed or off: the app isn't locked part way through.
let changingLock = false;
// the passes encrypting or decrypting attachments under way, which a lock stops and waits for
let passesUnderWay = 0;

// the attachments are encrypted after the vault, with a line saying how far it has got
async function finishLocking(justOn) {
	let line = null;
	passesUnderWay++;
	try {
		let whole = await Vault.finishLocking((done, of) => {
			if (of > 0)
				line = notice(t('encrypting', done, of), true);
		}, () => locking);
		if (line)
			noticeGone(line);
		if (justOn && whole)
			notice(t('masterPasswordOn'));
	} catch (e) {
		if (line)
			noticeGone(line);
		// until closed, and not over a dialog; a Peergos too old to finish it is said as it is
		let said = notice(e instanceof Vault.TooOld ? e.message : t('encryptingUnfinished', e.message), true,
			{label: t('close'), run: () => noticeGone(said)});
	} finally {
		passesUnderWay--;
	}
}

// a turning off cut short, here or on another device, is finished at the next unlock
async function finishUnlocking() {
	let line = null;
	passesUnderWay++;
	try {
		let whole = await Vault.finishUnlocking((done, of) => {
			if (of > 0)
				line = notice(t('decrypting', done, of), true);
		}, () => locking);
		if (line)
			noticeGone(line);
		if (! whole)
			return;
		$('lockButton').hidden = true;
		// not under an editor, whose draft would be drawn again
		if (mode == 'view') {
			vault = Vault.get();
			render();
		}
		notice(t('masterPasswordOff'));
	} catch (e) {
		if (line)
			noticeGone(line);
		// until closed, and not over a dialog
		let said = notice(t('decryptingUnfinished', e.message), true, {label: t('close'), run: () => noticeGone(said)});
	} finally {
		passesUnderWay--;
	}
}

function passwordBox(id, autocomplete, submit) {
	let box = el('input', {id, type: 'password', autocomplete});
	box.addEventListener('keydown', e => {
		if (e.key == 'Enter') {
			e.preventDefault();
			$('dialogActions').querySelector('[data-key="' + submit + '"]').click();
		}
	});
	return box;
}

function labelled(box, label, extra) {
	return el('div', {class: 'field'}, [el('label', {class: 'label', for: box.id, text: label}), box.type == 'password' ? peek(box) : box, extra]);
}

// A master password box with a button to see what is typed in it, as Bitwarden has, as the editor's password boxes
// have; back to dots when the app is out of sight
function peek(box) {
	let set = showing => {
		box.type = showing ? 'text' : 'password';
		toggle.setAttribute('aria-label', showing ? t('hide') : t('show'));
		toggle.title = toggle.getAttribute('aria-label');
		toggle.replaceChild(svg(showing ? 'eyeOff' : 'eye'), toggle.firstChild);
	};
	let toggle = button(t('show'), {icon: 'eye', iconOnly: true, cls: 'quiet', onclick: () => set(box.type != 'text')});
	let hide = () => box.isConnected ? set(false) : whenHidden.delete(hide);
	whenHidden.add(hide);
	return el('div', {class: 'with-button'}, [box, toggle]);
}

// a line under a box: a problem, or (ok) how far the work has got
function hintLine(message = el('p', {class: 'hint bad', hidden: true})) {
	message.say = (text, ok) => {
		message.textContent = text || '';
		message.hidden = text == null;
		message.classList.toggle('bad', ! ok);
	};
	return message;
}

// what is wrong with a new master password and its second typing, or null; the box it is about
function newPasswordProblem(box, again) {
	if (box.value == '')
		return [t('required'), box];
	if ([...box.value].length < Lock.MIN_LENGTH)
		return [t('masterPasswordShort', Lock.MIN_LENGTH), box];
	if (box.value != again.value)
		return [t('passwordsDiffer'), again];
	return null;
}

// Runs the change while its button shows it is working; a problem is said in the dialog, which stays open for another
// try. A wrong master password goes back to its box.
async function lockChange(go, message, current, run) {
	busy(go, t('working'));
	message.say(null);
	changingLock = true;
	try {
		await run();
		return true;
	} catch (e) {
		message.say(e.message);
		if (e instanceof Vault.WrongPassword && current && document.hasFocus()) {
			current.focus();
			current.select();
		}
		return false;
	} finally {
		changingLock = false;
		busy(go, null);
	}
}

// Cancel, Escape and Back do nothing while the change is being made: once sent it can't be taken back, and the dialog
// says how it went
function cancelLockChange() {
	return {key: 'cancel', label: t('cancel'), check: () => ! changingLock};
}

// what was typed isn't left in the closed dialog
function wipe(...boxes) {
	for (let box of boxes)
		box.value = '';
}

async function masterPasswordSettings() {
	if (! Vault.isOn())
		return turnOnLock();
	// turned on from another device since this one read the vault: it is unlocked with that password first
	if (! Vault.isUnlocked()) {
		location.reload();
		return;
	}
	let select = el('select', {id: 'lockAfter'}, LOCK_AFTER.map(v => el('option', {value: String(v), text: lockLabel(v)})));
	select.value = String(lockAfter());
	select.addEventListener('change', () => Layout.set('lockAfter', select.value == 'refresh' ? 'refresh' : Number(select.value)));
	let key = await ask({title: t('masterPassword'), body: [p(t('masterPasswordOnText')),
			labelled(select, t('lockAfter'), el('p', {class: 'hint', text: t('lockAfterHint')}))],
		actions: [{key: 'off', label: t('turnOff'), cls: 'danger'}, null, {key: 'change', label: t('changeMasterPassword')},
			{key: 'close', label: t('close'), cls: 'primary'}], cancel: 'close'});
	if (key == 'change')
		changeLock();
	else if (key == 'off')
		turnOffLock();
}

async function turnOnLock() {
	let empty = vault == null || vault.items.length == 0;
	let first = await ask({title: t('turnOnTitle'), body: [p(t('masterPasswordOffText')),
			el('div', {class: 'warn-box'}, [svg('alert'), el('span', {text: t('masterPasswordNoRecovery')})]),
			p(t('masterPasswordSignIn'))],
		actions: [null, {key: 'cancel', label: t('cancel')}, empty ? null : {key: 'backup', label: t('exportBackup')},
			{key: 'go', label: t('continue'), cls: 'primary'}].filter((a, i) => a != null || i == 0), cancel: 'cancel'});
	if (first == 'backup')
		return startExport();
	if (first != 'go')
		return;
	if (Vault.offline()) {
		notice(t('offline'));
		return;
	}
	let box = passwordBox('newMaster', 'new-password', 'on'), again = passwordBox('newMasterAgain', 'new-password', 'on');
	let message = hintLine();
	let on = await ask({title: t('turnOnTitle'), body: [p(t('masterPasswordChoose', Lock.MIN_LENGTH)),
			labelled(box, t('masterPassword')), labelled(again, t('confirmPassword'), message)],
		actions: [null, cancelLockChange(), {key: 'on', label: t('turnOn'), cls: 'primary', check: async () => {
			let problem = newPasswordProblem(box, again);
			if (problem) {
				message.say(problem[0]);
				if (document.hasFocus())
					problem[1].focus();
				return false;
			}
			return lockChange($('dialogActions').querySelector('[data-key="on"]'), message, null, () => Vault.turnOn(box.value));
		}}],
		cancel: 'cancel', focus: '#newMaster'});
	wipe(box, again);
	if (on != 'on')
		return;
	lastUsed = Date.now();
	vault = Vault.get();
	render();
	finishLocking(true);
}

async function changeLock() {
	let current = passwordBox('oldMaster', 'current-password', 'change');
	let box = passwordBox('newMaster', 'new-password', 'change'), again = passwordBox('newMasterAgain', 'new-password', 'change');
	let message = hintLine();
	let changed = await ask({title: t('changeMasterPassword'), body: [p(t('masterPasswordChoose', Lock.MIN_LENGTH)),
			labelled(current, t('currentMasterPassword')), labelled(box, t('newMasterPassword')), labelled(again, t('confirmPassword'), message)],
		actions: [null, cancelLockChange(), {key: 'change', label: t('changeMasterPassword'), cls: 'primary', check: async () => {
			let problem = current.value == '' ? [t('required'), current] : newPasswordProblem(box, again);
			if (problem) {
				message.say(problem[0]);
				if (document.hasFocus())
					problem[1].focus();
				return false;
			}
			if (Vault.offline()) {
				message.say(t('offline'));
				return false;
			}
			return lockChange($('dialogActions').querySelector('[data-key="change"]'), message, current, () => Vault.changePassword(current.value, box.value));
		}}],
		cancel: 'cancel', focus: '#oldMaster'});
	wipe(current, box, again);
	if (changed == 'change')
		notice(t('masterPasswordChanged'));
}

async function turnOffLock() {
	let current = passwordBox('oldMaster', 'current-password', 'off');
	let message = hintLine();
	let off = await ask({title: t('turnOffTitle'), body: [p(t('masterPasswordOffWarning')), labelled(current, t('masterPassword'), message)],
		actions: [null, cancelLockChange(), {key: 'off', label: t('turnOff'), cls: 'danger-outline', check: async () => {
			if (current.value == '') {
				message.say(t('required'));
				return false;
			}
			if (Vault.offline()) {
				message.say(t('offline'));
				return false;
			}
			let go = $('dialogActions').querySelector('[data-key="off"]');
			return lockChange(go, message, current, () => Vault.turnOff(current.value, (done, of) => {
				if (of > 0)
					message.say(t('decrypting', done, of), true);
			}).catch(e => {
				// the encrypting it stopped goes on
				if (Vault.unfinished() == 'locking')
					finishLocking(false);
				throw e;
			}));
		}}],
		cancel: 'cancel', focus: '#oldMaster'});
	wipe(current);
	if (off != 'off')
		return;
	vault = Vault.get();
	render();
	notice(t('masterPasswordOff'));
}

// As Bitwarden asks before an export: the master password, when there is one. Whether it was typed right.
async function confirmMasterPassword() {
	let current = passwordBox('confirmMaster', 'current-password', 'ok');
	let message = hintLine();
	let key = await ask({title: t('confirmExport'), body: [p(t('confirmExportText')), labelled(current, t('masterPassword'), message)],
		actions: [null, {key: 'cancel', label: t('cancel')}, {key: 'ok', label: t('export'), cls: 'primary', check: async () => {
			if (current.value == '') {
				message.say(t('required'));
				return false;
			}
			let go = $('dialogActions').querySelector('[data-key="ok"]');
			busy(go, t('working'));
			let right = await Vault.check(current.value).catch(e => e);
			busy(go, null);
			if (right !== true) {
				message.say(right instanceof Error ? right.message : t('wrongMasterPassword'));
				if (document.hasFocus()) {
					current.focus();
					current.select();
				}
			}
			return right === true;
		}}],
		cancel: 'cancel', focus: '#confirmMaster'});
	wipe(current);
	return key == 'ok';
}

// ------------------------------------------------------------ wiring

function applyTheme(theme) {
	document.documentElement.setAttribute('data-theme', theme == 'dark-mode' ? 'dark' : 'light');
}

// the bar's More (Import and Export on a phone) and the menu of the folder the list shows
const MENUS = [['moreButton', 'moreMenu'], ['folderButton', 'folderMenu']];

function closeMenu() {
	for (let [b, m] of MENUS) {
		if ($(m).hidden)
			continue;
		let inside = $(m).contains(document.activeElement);
		$(m).hidden = true;
		$(b).setAttribute('aria-expanded', 'false');
		// the keyboard, on a menu item, goes to the menu's button: what the item opens hands it back there
		if (inside)
			$(b).focus();
	}
}

// Below 1100 px the sidebar folds to a rail of icons, so the item keeps its room; its button folds and unfolds it, and
// what was chosen is kept for screens as wide. Its edge drags it wider or narrower, as KeePassXC's and Bitwarden's do,
// and the width is kept for every screen, drawn no wider than leaves the item its room there.
const roomy = window.matchMedia('(min-width: 1100px)');
const SIDE_MIN = 180, SIDE_MAX = 400, SIDE_STEP = 16, ITEM_ROOM = 360;

function sideStyle(name) {
	return parseFloat(getComputedStyle($('panes')).getPropertyValue(name));
}

// as wide as leaves the item its room, but never narrower than the default, which the narrowest screens give it less
function sideMax() {
	return Math.max(sideStyle('--side-preset'), Math.min(SIDE_MAX, window.innerWidth - sideStyle('--list') - ITEM_ROOM));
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
	$('sidebarButton').setAttribute('aria-label', label);
	$('sidebarButton').title = label;
	$('sidebarButton').setAttribute('aria-expanded', String(! rail));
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
$('sidebarButton').addEventListener('click', () => setRail(! $('panes').classList.contains('railed')));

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
	sideDrag = {x: e.clientX, from: $('nav').getBoundingClientRect().width, to: null};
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

// the list is drawn again once typing pauses, not at every key
let searchTimer = null;
$('search').addEventListener('input', e => {
	query = e.target.value;
	// typed on a phone's home: what it finds in everything, on the list's screen. Not while the vault is read, nor
	// before it has anything in it: the list is drawn as it comes
	if (phone.matches && $('app').className == 'show-home' && query.trim() != '' && vault != null && ! $('panes').hidden) {
		clearTimeout(searchTimer);
		navTo('all');
		return;
	}
	clearTimeout(searchTimer);
	searchTimer = setTimeout(renderList, 120);
});
// as in KeePassXC: Down goes from the search to the results and Enter opens the first; Up and Down move along them
$('search').addEventListener('keydown', e => {
	// not the Enter or arrow that picks a word in an input method
	if (e.isComposing || e.keyCode == 229)
		return;
	if (e.key != 'ArrowDown' && ! (e.key == 'Enter' && query.trim() != ''))
		return;
	// the list for what is typed, not for what was there before the pause
	clearTimeout(searchTimer);
	renderList();
	let first = $('items').querySelector('.row .open');
	if (first == null || first.getClientRects().length == 0)
		return;
	e.preventDefault();
	first.focus();
	if (e.key == 'Enter')
		first.click();
});
$('items').addEventListener('keydown', e => {
	let step = {ArrowDown: 1, ArrowUp: -1}[e.key];
	if (! step || ! e.target.classList.contains('open'))
		return;
	e.preventDefault();
	let rows = [...$('items').querySelectorAll('.row .open')];
	let next = rows[rows.indexOf(e.target) + step] || (step < 0 ? $('search') : null);
	if (next)
		next.focus();
});
$('sort').addEventListener('change', e => {
	Layout.set('sort', e.target.value);
	renderList();
});
// up a screen on a phone: to the folder this one was opened from, or home
$('listBack').addEventListener('click', () => {
	if (history.state && history.state.passwordsList != null)
		history.back();
	else
		showHome();
});
for (let id of ['newButton', 'fabNew', 'firstNew'])
	$(id).addEventListener('click', () => startNew());
// the editor is left first, as for New and Folders: an import's tally mustn't open over it
for (let id of ['importButton', 'menuImport', 'firstImport'])
	$(id).addEventListener('click', () => {
		closeMenu();
		// refused during an import before anything is left
		if (importing)
			notice(t('importing'), true);
		else
			leaveEdit(() => startImport());
	});
// Lock asks about an edit not saved, as leaving it does
$('lockButton').addEventListener('click', () => leaveEdit(() => lockNow()));
$('menuMasterPassword').addEventListener('click', () => {
	closeMenu();
	if (importing)
		notice(t('importing'), true);
	else
		leaveEdit(() => masterPasswordSettings());
});
for (let id of ['exportButton', 'menuExport'])
	$(id).addEventListener('click', () => {
		closeMenu();
		// the files an import is still writing would be left out
		if (importing)
			notice(t('importing'), true);
		else if (vault == null || vault.items.length == 0)
			notice(t('nothingToExport'));
		else
			startExport();
	});
// what the folder menu does is to the folder the list shows, as it is when chosen
for (let [id, run] of [['menuNewInside', makeFolder], ['menuRename', renameFolder], ['menuDelete', deleteFolder]])
	$(id).addEventListener('click', () => {
		closeMenu();
		let node = shownFolder();
		if (node)
			folderAction(() => run(node));
	});
for (let [b, m] of MENUS) {
	$(b).addEventListener('click', e => {
		e.stopPropagation();
		// its folder's change still being written: the menu waits, as New folder does
		if (b == 'folderButton' && foldersWaiting && ! saving) {
			notice(t('foldersSlow'));
			return;
		}
		let open = $(m).hidden;
		closeMenu();
		$(m).hidden = ! open;
		$(b).setAttribute('aria-expanded', String(open));
		// Import and Export are in the bar beside it when the screen is wide
		if (open)
			[...$(m).querySelectorAll('button')].find(x => x.getClientRects().length > 0).focus();
	});
	// not on a focus going nowhere: a click on a button in Safari moves no focus, and the menu has to stay for it
	$(b).parentNode.addEventListener('focusout', e => {
		if (! $(m).hidden && e.relatedTarget != null && ! e.currentTarget.contains(e.relatedTarget))
			closeMenu();
	});
}
document.addEventListener('click', e => {
	if (MENUS.some(([b, m]) => ! $(m).hidden && ! $(m).contains(e.target)))
		closeMenu();
});
$('fileInput').addEventListener('change', e => {
	let file = e.target.files[0];
	if (file)
		importFile(file);
});
$('retryButton').addEventListener('click', () => start());
document.addEventListener('keydown', e => {
	if (e.isComposing || e.keyCode == 229)
		return;
	// Ctrl+S saves the edit; under a dialog it does nothing, and is still not the browser's own Save page
	if ((e.ctrlKey || e.metaKey) && (e.key == 's' || e.key == 'S') && (mode == 'edit' || e.repeat)) {
		e.preventDefault();
		if (mode == 'edit')
			saveDraft();
		return;
	}
	if (dialogOpen)
		return;
	// the search, as in Bitwarden and KeePassXC, rather than the browser's find in the app's frame
	if ((e.ctrlKey || e.metaKey) && ! e.altKey && (e.key == 'f' || e.key == 'F') && $('search').getClientRects().length > 0) {
		e.preventDefault();
		$('search').focus();
		$('search').select();
		return;
	}
	if (e.key == 'Escape') {
		let menu = MENUS.find(([b, m]) => ! $(m).hidden);
		if (menu) {
			closeMenu();
			$(menu[0]).focus();
		} else if (mode == 'edit') {
			e.preventDefault();
			leaveEdit(() => {});
		} else if ($('app').className == 'show-detail') {
			toList();
			renderList();
			focusInSight();
		} else if (phone.matches && $('app').className == 'show-list' && e.target == $('search') && $('search').value != '') {
			// in the search with something typed, Escape clears it first, in every browser
			e.preventDefault();
			$('search').value = '';
			$('search').dispatchEvent(new Event('input'));
		} else if (phone.matches && $('app').className == 'show-list') {
			$('listBack').click();
		}
	}
});
// the phone's Back: a dialog closes, an editor is left as Cancel leaves it, an item goes back to the list
window.addEventListener('popstate', async () => {
	let keep = keepDialog;
	keepDialog = false;
	// an open menu closes as a dialog does, and nothing goes back with it
	if (dialogOpen || keep || MENUS.some(([b, m]) => ! $(m).hidden)) {
		if (! keep)
			document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape'}));
		// the step comes back only while an item, the editor or a phone's list is in sight: the app's own Back, as
		// when an item deleted on another device closes under its dialog, leaves none behind, the list's own still there
		if (mode == 'edit' || $('app').className == 'show-detail')
			openStep();
		else if (phone.matches && $('app').className == 'show-list' && (history.state || {}).passwordsList !== nav)
			history.pushState({passwordsList: nav}, '');
		return;
	}
	if (mode == 'edit') {
		// as Cancel does: back to the item (a new one, to the list), or still editing if the changes are kept. The
		// step comes back first, so a second Back over "Discard your changes?" answers it rather than closing the app
		openStep();
		await leaveEdit(() => {});
		return;
	}
	// back from the item to the list it was opened from, or home; from a list to the one it was opened from, or home
	let s = history.state || {};
	if ($('app').className == 'show-detail' || phone.matches && $('app').className == 'show-list') {
		if (s.passwordsList == null && phone.matches) {
			showHome();
			return;
		}
		let list = $('app').className == 'show-detail';
		setView('list');
		if (s.passwordsList != null && s.passwordsList !== nav) {
			nav = s.passwordsList;
			if (navGone())
				nav = 'all';
			$('items').scrollTop = 0;
			renderNav();
		} else if (! list) {
			return;
		}
		renderList();
		focusInSight();
	}
});

// what was shown is hidden again when the app goes out of sight, and what another device saved is read in
document.addEventListener('visibilitychange', () => {
	if (document.hidden) {
		if (revealed.size > 0) {
			revealed.clear();
			if (mode == 'view')
				renderDetail();
		}
		for (let hide of [...whenHidden])
			hide();
		return;
	}
	// back after longer than the lock allows: locked before anything is read in
	if (idleTooLong()) {
		lockNow();
		return;
	}
	refresh();
});

// what another device saved is read in when the app comes back into sight or online, unless something is under way
// or it is locked; offline, what is on screen stays
async function refresh() {
	if (mode == 'view' && ! saving && ! importing && ! dialogOpen && ! Vault.offline() && $('lockScreen').hidden) {
		try {
			// as shown: an encrypting pass may have read it already
			let was = ! $('lockButton').hidden;
			vault = await Vault.load(true);
			if (was && ! Vault.isOn() && passesUnderWay == 0)
				notice(t('lockOffElsewhere'));
			let had = document.activeElement;
			render();
			tellLanded(vault);
			// its row or item gone with the redraw: the keyboard gets a place
			if (had && had !== document.body && (! document.contains(had) || had.getClientRects().length == 0))
				focusInSight();
		} catch (e) {
			// locked on another device meanwhile (the password turned on, or off and on again): what is shown goes
			if (e instanceof Vault.Locked)
				location.reload();
		}
	}
}
addEventListener('online', refresh);

async function start() {
	$('loadError').hidden = true;
	$('loading').hidden = false;
	try {
		vault = await Vault.load();
	} catch (e) {
		$('loading').hidden = true;
		if (e instanceof Vault.Locked) {
			showLocked();
			return;
		}
		$('loadErrorText').textContent = t('couldNotLoad', e.message);
		$('loadError').hidden = false;
		return;
	}
	$('loading').hidden = true;
	render();
	// the search has the cursor on a wide screen; on a phone it would open the keyboard over the list
	if (vault.items.length > 0 && window.matchMedia('(min-width: 761px)').matches && document.hasFocus())
		$('search').focus();
	// turning the master password on or off, left part way here or on another device, is finished once unlocked
	let left = Vault.unfinished();
	if (left == 'locking')
		finishLocking(false);
	else if (left == 'unlocking')
		finishUnlocking();
}

translatePage();
applyTheme(params.get('theme'));
applyRail();
start();
