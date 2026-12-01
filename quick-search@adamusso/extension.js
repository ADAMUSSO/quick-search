// SPDX-License-Identifier: GPL-2.0-or-later
//
// Quick Search: a Spotlight-style search box.
//
// Super+Space opens a floating box near the top of the screen. It searches
// apps (including system actions), open windows, files, settings and the
// other GNOME search providers, evaluates math and offers a web search.
//
// Keys: arrows / Tab / Ctrl+N and Ctrl+P move, Enter opens, Ctrl+Enter opens
// an app in a new window, Esc or a click outside closes. Super+Space again
// closes it too.
//
// While closed the box does not exist: after the close animation the whole
// UI (actors, blur, provider D-Bus proxies) is destroyed and rebuilt on the
// next open. Only this class, the settings and the last query stay in
// memory. Nothing runs in the background.

import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

import {SearchPopup} from './searchPopup.js';

const KEYBINDING = 'toggle-search';

// Last query. Kept outside the instance so a screen lock (which disables
// the extension) does not forget it.
let lastQuery = '';

export default class QuickSearchExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._popup = null;

        Main.wm.addKeybinding(KEYBINDING, this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW |
            Shell.ActionMode.POPUP,
            () => this.toggle());
    }

    disable() {
        Main.wm.removeKeybinding(KEYBINDING);
        const popup = this._popup;
        this._popup = null;
        popup?.destroy();
        this._settings = null;
    }

    toggle() {
        if (this._popup?.isOpen) {
            this._popup.close();
            return;
        }

        // During the close animation the popup still exists; just reopen it
        if (!this._popup) {
            const popup = new SearchPopup(this._settings, lastQuery, query => {
                lastQuery = query;
                if (this._popup === popup) {
                    this._popup = null;
                    popup.destroy();
                }
            });
            this._popup = popup;
        }
        this._popup.open();
    }
}
