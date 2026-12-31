# example-apps
A collection of example apps for running in Peergos

If you stumbled here without knowing what Peergos is, try this:

[![Intro to Peergos](https://img.youtube.com/vi/REc8QfKxTik/0.jpg)](https://youtu.be/REc8QfKxTik)


Peergos repository [https://github.com/Peergos/peergos](https://github.com/Peergos/peergos).


### Installation
If you are self-hosting or have an account on peergos.net or peergos-demo.net
1. click the launcher icon (top icon on left hand side menu)
2. click custom apps button
3. click install next to desired app

Manual instructions for additional/experimental apps
1. From the top of this page click the green 'Code' button and select 'Download Zip'.
2. Unzip file and upload desired application folder to Peergos
3. Navigate into application folder, open the context menu for the file 'peergos-app.json' and choose 'Install App'
4. Make sure to take note of the file associations and permissions requested
5. Installed Apps are displayed on the Launcher page (top icon in left menu)


### Developer documentation
#### https://book.peergos.org/features/apps.html

## CK-Editor
#### https://github.com/ckeditor/ckeditor5

Rich text editor. Loads/Saves .html files
See doc2html app below to convert other document formats to html

## Doc2Html
#### https://github.com/mwilliamson/mammoth.js/ 
#### https://github.com/xwiki-labs/office-converter

Convert .docx and .odt files to .html files

## Html2doc
#### https://github.com/t3rmian/html-to-docx-js-client-demo

Convert .html to .docx files

## Document-Viewer
#### https://github.com/VolodymyrBaydalka/docxjs
#### https://github.com/xwiki-labs/office-converters

View .docx and .odt files

## LuckySheet
#### https://github.com/dream-num/Luckysheet
#### https://github.com/xwiki-labs/office-converters

Spreadsheet.  Data is stored in a a json formatted file with extension .sheet 

Can import to some degree xlsx, ods spreadsheet files

## LuckySheet2Excel
#### https://github.com/dream-num/Luckysheet
#### https://github.com/yatessss/Luckyexcel

Convert Luckysheet .sheet file to a Microsoft Excel xlsx file. Very experimental and not supported. 


## .docx extractor. Save content as .html (Formatting not preserved)
#### https://gitlab.coko.foundation/XSweet/XSweet

**Before installing, download SaxonJS2.js from https://www.saxonica.com/saxon-js/index.xml and copy into assets folder**

## Tldraw
#### https://github.com/tldraw/tldraw-v1

Drawing & Whiteboard. Edit .tldr files.

This is the original 2021-2022 version, released under MIT. 

## Draw.io
#### https://github.com/jgraph/drawio

Diagramming and visualization. Edit .drawio files

Based on release 21.2.7 - May 3 2023, licensed under Apache v2

## Notes
#### https://github.com/codex-team/editor.js

Block-style editor. Edit .note files

## Plain Notes

Plain text notes, each a .txt file in a folder of your Drive that you choose once in Peergos' folder picker, or in a folder inside it - so the notes can be shared, synced to your devices and opened in other apps. A note's title is its file name, and the folders inside are a tree in the sidebar, where new ones are made and notes moved to; the search covers every folder, and Enter on a title no note has makes that note. A name Windows or Android can't take is flagged, as folder sync leaves it out there. Needs no manifest permission: the picker is the consent. Rename and move keep a note's sharing on a Peergos with the folder API's rename and move; on an older one they are a copy and a delete, and no folder can be made. Its text follows the Peergos language (`lang` param, else `navigator.language`); the strings are in `assets/i18n.js`.

## Passwords

A password manager: logins, cards, identities, secure notes and SSH keys, the item types Bitwarden's apps offer, kept as one `vault.json` in the app's own data folder (`STORE_APP_DATA`), with attachments beside it. Each item is stored as Bitwarden's plain JSON export writes it, so importing a Bitwarden `.json` or `.zip` and exporting again loses nothing (a vault that holds both folders and an organisation's collections gives Bitwarden its folders, as Bitwarden reads only one of the two, and keeps the collections under `peergosCollections` for this app). Attachments of up to 500 MB each can be added to any item, and come in with a Bitwarden `.zip` or this app's own. An item of a type Bitwarden hasn't released yet (bank account, driver's licence, passport) shows its name, notes, custom fields and attachments, which can be edited, and the rest of it is kept as it came. The app also imports Bitwarden's password-protected `.json` (the key made with PBKDF2, or Argon2id from [hash-wasm](https://github.com/Daninet/hash-wasm) 4.12.0, MIT) and Bitwarden, KeePassXC and Firefox CSV. It imports KeePass databases (`.kdbx`, KDBX 3.1 and 4.x, with a password and optionally a key file) and exports one (KDBX 4, Argon2id and AES-256), read and written with [kdbxweb](https://github.com/keeweb/kdbxweb) 2.1.1 (MIT) and hash-wasm's Argon2: folders are groups, and an item's fields follow KeePassXC's own Bitwarden import (the code in `otp`, more websites in `KP2A_URL_n`, a card's and an identity's fields as `card_` and `identity_` attributes, one per field, passkeys as KeePassXC's, password history as earlier versions), so a round trip through KeePassXC keeps what KeePass has a place for; the export says which items hold more (re-prompt, match rules, archive dates, checkbox fields, passkey details, the unreleased types), and the import what it left out (the recycle bin, tags, expiry dates, Auto-Type, the history of other fields). Folders can be made, renamed and deleted, and nest: a folder named `Work/Clients` shows inside `Work`, as Bitwarden nests them, and becomes a group inside a group in a KeePass export. The sidebar lists all items, favourites, one-time codes, each type and the folder tree; its edge can be dragged to make it wider or narrower, and how it is laid out is kept on the device, not in the vault. A login's password can be made with a generator like Bitwarden's. One-time codes (RFC 6238, with WebCrypto) are shown with a countdown; a key is added by typing it, or from a photo, screenshot or pasted picture of its QR code (read with [jsQR](https://github.com/cozmo/jsQR) 1.4.0, Apache v2), and a list of `otpauth://` links goes to and from Aegis and other authenticator apps. Before every save the vault is read again and only the change is applied, so an edit from another device is kept, and the save is sent with the read's ETag in If-Match, so on a Peergos that honours it a save from another device at the same moment isn't lost either; an item changed on another device since it was opened for editing isn't written over, but kept beside the new version if the user chooses. Exports, and attachments saved from their items, go into the home folder through Peergos' save API, named with the time to the second, as an older Peergos replaces a file of the same name there without asking; KeePassXC 2.8 imports the logins, cards, identities and notes from the `.json` export, but of SSH keys, bank accounts, driver's licences and passports it keeps only the name, notes and custom fields, and it reads a Bitwarden Steam Guard key wrongly; the export says so. An optional master password, as Bitwarden's (at least 12 characters, and nothing to recover it with), encrypts the vault and its attachments: a random vault key, wrapped with a key made from the password with hash-wasm's Argon2id (64 MiB, 3 passes), is held only in the page's memory while it is unlocked, each attachment is copied encrypted with a key of its own, kept in the vault, before its unencrypted file is deleted, everything is AES-GCM with WebCrypto, and the app locks by reloading, after 1 minute to 4 hours unused (15 minutes unless another time is chosen on the device) or only when it is closed. Changing the password wraps the same key again, so other devices stay unlocked, and an export asks for it. It needs a Peergos that refuses a write over another device's save (If-Match); an older one is asked to update first. Its text follows the Peergos language (`lang` param, else `navigator.language`); the strings are in `assets/i18n.js`.

## Mini-photo-editor
#### https://github.com/xdadda/mini-photo-editor

## TUI-Image-Editor
#### https://github.com/nhn/tui.image-editor

## PaintZ
#### https://github.com/zmyaro/paintz

MS Paint clone

## jspaint
#### https://github.com/1j01/jspaint

Classic MS Paint clone

## TUI-Markdown
#### https://github.com/nhn/tui.editor

WYSIWYG Markdown Editor

## Todo
#### https://github.com/DumbWareio/DumbKan

## Address Book

Manage contacts in multiple address books. Uses the MANAGE_CONTACTS permission, so it reads and writes the same contacts that Peergos serves over CardDAV to phones and desktop clients. Contacts can be imported from .vcf files.

## Tasks

## TodoMVC
#### https://github.com/1Marc/todomvc-vanillajs-2022

## Calculator
#### https://github.com/intel/webapps-scientific-calculator

## Webamp
#### https://github.com/captbaritone/webamp

Winamp 2 implemented in JavaScript

## Audio Player
#### https://luna.liriliri.io/?path=/story/music-player--music-player

Play all audio files in a folder

## Image Slideshow
#### https://luna.liriliri.io/?path=/story/gallery--gallery

View all image files in a folder

## TiddlyWiki
#### https://github.com/Jermolene/TiddlyWiki5

A non-linear personal web notebook

## Device Capture

## VLC.js
#### https://github.com/Krowemoh/vlc.js

Media player

## Doom (Shareware)
#### https://sourceforge.net/projects/jsdosbox

Doom running inside jsdosbox emulator

## Astronomy sky map
#### https://sourceforge.net/projects/ikpegasi

## Chat-api
Example of how to use the chat-api for App communication (eg multi-player games)

## Chat
Example of how to use the chat-api (v1)

## audio-recorder
#### https://wavesurfer.xyz
audio recording app - incomplete and non-functional

## ebook-reader
#### https://github.com/futurepress/epubjs-reader/
Read epub files

## email-client

Example of using mailbox api

## pretty-diff
#### https://github.com/prettydiff/prettydiff

Display the difference between two text files

## image-viewer
#### https://github.com/ThaUnknown/pwa-haven/tree/main/img-viewer

Display/Rotate/Scale an image file

## Sudoku
#### https://github.com/raravi/sudoku

Play Sudoku

## Projectify
#### https://github.com/thaddeusjiang/projectify

Project management app for TiddlyWiki: 

## Feather-Wiki
#### https://codeberg.org/Alamantus/FeatherWiki

A tiny tool for simple, self-contained wikis

## Album
#### https://github.com/disintegration/quiet

Create shareable albums

## Photo-roll
#### https://github.com/disintegration/quiet

Like Album app above, but only one instance of this app can be installed. Supports HEIC files

## Forum
#### https://github.com/disintegration/bebop

Create forums

## Exiftool
#### https://github.com/uswriting/exiftool/

Read media file metadata using Exiftool compiled to webassembly

## Media-metadata-scrubber
#### https://github.com/xdadda/mini-exif

Supported metadata only: TIFF, EXIF, GPS

## Pandoc
#### https://github.com/tweag/pandoc-wasm + https://github.com/tarleb/pandoc-logo

Pandoc compiled to webassembly. Not all conversions currently supported

## Heic2jpg
#### https://github.com/strukturag/libheif

Decode and export HEIC image files to JPG using libheif compiled to webassembly

## WebOffice
#### https://github.com/allotropia/zetajs/tree/main/examples/web-office

Office suite based on ZetaJS / LibreOffice

The UI follows the Peergos language (`lang` param, else `navigator.language`). LibreOffice translations are loaded on demand from `assets/lang/<lang>.data`, built from the official LibreOffice langpacks by `weboffice/tools/make-langpack.py` (`pip install brotli fonttools`, then `python3 make-langpack.py de el es fr it ko nl pl zh-CN`). The zh-CN and ko packs include a subset Noto Sans CJK font. The wrapper's own strings are in `assets/i18n.js`.

## File2PDF
#### https://github.com/allotropia/zetajs/tree/main/examples/convertpdf

Convert file to PDF


## text-editor
very simple text-editor using a html textarea

## Chess
#### https://github.com/webxdc/ChessBoard.xdc

Chess over chat-api

## TicTacToe
#### https://github.com/webxdc/tictactoe.xdc

TicTacToe over chat-api

## file-picker
Example of how to use the file picker api call


## folder-picker
Example of how to use the folder picker api call

