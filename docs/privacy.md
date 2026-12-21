---
title: Privacy Policy for AnchorDiff
permalink: /privacy/
---

# Privacy Policy for AnchorDiff

Last updated: 2026-12-21

AnchorDiff is a browser extension that remembers where you stopped reading and shows what changed on a page since you left. It works entirely inside your browser. It has no server, no account, no analytics and no advertising.

## What data AnchorDiff handles

AnchorDiff only works on pages where you have turned it on, by clicking its toolbar icon on a tab, by choosing its right-click menu item on a tab, or by granting it access to a site or to all sites. On those pages it saves, for each document:

- the page address and title, so the saved position can be listed and reopened;
- a short quote (up to about 240 characters, plus about 32 characters either side) of the passage at the top of your screen, or of the text you selected if you chose your place yourself, the headings above it, and your scroll position, so your place can be found again;
- for PDFs, the page number, and for PDFs shown by a website's own viewer, a short quote from that page;
- a fingerprint of the page's content: one-way hashes of its paragraphs, headings and code blocks. These are used to count what changed and cannot be turned back into the text;
- for PDFs, a fingerprint of the file (its size and hashes of its first and last 64 KB), so the same PDF is recognised at a different address.

### The right-click menu

AnchorDiff adds one item to the right-click menu, "Save as reading position", which appears when you have selected text. It does nothing until you choose it. When you do, AnchorDiff reads the selection in that tab and saves a short quote of it, as described above, as your place in that document. If AnchorDiff was not yet active on that tab, choosing the item turns it on there, the same as clicking the toolbar icon. The selected text is stored on your device like any other saved position and is not sent anywhere.

It also saves your settings: whether automatic restore is on, whether Incognito windows are allowed, and the list of sites you have told it never to run on.

## Where the data is stored

Everything is stored on your device, in the extension's own storage inside your Chrome or Firefox profile. Nothing is synced to your Google or Mozilla account and nothing is sent to the developer or to anyone else.

## Network requests

AnchorDiff makes one kind of network request. When you open a PDF on a page where the extension is active, it re-requests that same PDF from the address you are already viewing, using your existing session with that site, in order to compute the file fingerprint described above. The response is used locally and is not sent anywhere.

AnchorDiff does not contact any other server and does not load remote code. The video in its tutorial is included in the extension and plays from your device.

## Third parties and data sharing

AnchorDiff uses no third-party services. Your data is not sold, shared or transferred to anyone.

## Incognito

AnchorDiff does nothing in Incognito windows (private windows in Firefox) unless you both allow the extension there in your browser's extension settings and turn on "Save positions in Incognito windows" ("private windows" in Firefox) in its settings. If you do, positions saved there are kept after the window closes.

## Retention and deletion

- At most 500 saved positions (25 MB) are kept. When the limit is reached, the positions you have not used for longest are removed first.
- A saved position that has not been used for 180 days is removed.
- You can remove any single saved position from the Saved tab, or all of them from Settings ("Delete all saved positions").
- Removing the extension deletes all of its data.

## Your controls

- Site access is yours to grant and to take back, per site or for all sites, in Settings or in your browser's extension settings.
- The "Never run on" list stops AnchorDiff saving or restoring anything on the sites you name.
- Automatic restore can be switched off.

## Changes to this policy

If AnchorDiff's handling of data changes, this policy will be updated and the "Last updated" date above will change. Material changes will also be described in the extension's release notes.

## Contact

Questions about this policy: open an issue at <https://github.com/carlHandy/anchordiff/issues>.
