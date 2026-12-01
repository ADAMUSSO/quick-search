// SPDX-License-Identifier: GPL-2.0-or-later
//
// Quick Search preferences.
//
// Everything is stored in GSettings right away; the Shell reads it on the
// next open (the popup is rebuilt every time) and the shortcut changes
// immediately.

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

const ENGINES = [
    ['Google', 'https://www.google.com/search?q=%s'],
    ['DuckDuckGo', 'https://duckduckgo.com/?q=%s'],
    ['Bing', 'https://www.bing.com/search?q=%s'],
    ['Startpage', 'https://www.startpage.com/do/search?query=%s'],
    ['Ecosia', 'https://www.ecosia.org/search?q=%s'],
];
const CUSTOM = ENGINES.length;

// Keys reset by "Restore defaults" (the shortcut stays)
const RESETTABLE = [
    'blur-background', 'blur-radius', 'background-dim', 'panel-opacity',
    'results-height', 'show-calculator', 'show-windows', 'show-drives',
    'web-search-url',
];

// GTK rejects `subtitle: undefined`, so only pass it when set
const rowProps = (title, subtitle) => (subtitle ? {title, subtitle} : {title});

/**
 * A row with a slider bound to a GSettings key (int or double).
 *
 * @param {Gio.Settings} settings
 * @param {object} params
 * @returns {Adw.ActionRow}
 */
function sliderRow(settings, {key, title, subtitle, min, max, step, digits, format}) {
    const row = new Adw.ActionRow(rowProps(title, subtitle));
    const adjustment = new Gtk.Adjustment({
        lower: min,
        upper: max,
        step_increment: step,
        page_increment: step * 5,
    });
    const scale = new Gtk.Scale({
        adjustment,
        digits,
        draw_value: true,
        value_pos: Gtk.PositionType.LEFT,
        hexpand: true,
        valign: Gtk.Align.CENTER,
        width_request: 220,
    });
    scale.set_format_value_func((_scale, value) => format(value));
    // Two-way binding; it goes away with the window
    settings.bind(key, adjustment, 'value', Gio.SettingsBindFlags.DEFAULT);
    row.add_suffix(scale);
    return row;
}

function switchRow(settings, {key, title, subtitle}) {
    const row = new Adw.SwitchRow(rowProps(title, subtitle));
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

const percent = value => `${Math.round(value * 100)} %`;

export default class QuickSearchPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        // The window keeps the settings alive while open
        window._quickSearchSettings = settings;
        window.set_default_size(640, 820);

        const page = new Adw.PreferencesPage({
            title: 'Quick Search',
            icon_name: 'edit-find-symbolic',
        });
        window.add(page);

        page.add(this._backgroundGroup(settings));
        page.add(this._panelGroup(settings));
        page.add(this._resultsGroup(settings));
        page.add(this._shortcutGroup(settings, window));
        page.add(this._resetGroup(settings));
    }

    _backgroundGroup(settings) {
        const group = new Adw.PreferencesGroup({
            title: 'Background',
            description: 'What is behind the search box while it is open',
        });

        group.add(switchRow(settings, {
            key: 'blur-background',
            title: 'Blur background',
            subtitle: 'A blurred snapshot of the screen, taken once when the box opens',
        }));

        const strength = sliderRow(settings, {
            key: 'blur-radius',
            title: 'Blur strength',
            min: 4,
            max: 64,
            step: 2,
            digits: 0,
            format: value => `${Math.round(value)} px`,
        });
        settings.bind('blur-background', strength, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(strength);

        group.add(sliderRow(settings, {
            key: 'background-dim',
            title: 'Darken background',
            min: 0,
            max: 0.7,
            step: 0.02,
            digits: 2,
            format: percent,
        }));
        return group;
    }

    _panelGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Search Box'});

        const opacity = sliderRow(settings, {
            key: 'panel-opacity',
            title: 'Opacity',
            subtitle: 'Lower shows more of the blurred background through the box',
            min: 0.5,
            max: 1,
            step: 0.02,
            digits: 2,
            format: percent,
        });
        // Without blur the panel is always opaque (else unreadable)
        settings.bind('blur-background', opacity, 'sensitive', Gio.SettingsBindFlags.GET);
        group.add(opacity);

        group.add(sliderRow(settings, {
            key: 'results-height',
            title: 'Results height',
            subtitle: 'The box grows to this height once you start typing',
            min: 240,
            max: 720,
            step: 20,
            digits: 0,
            format: value => `${Math.round(value)} px`,
        }));
        return group;
    }

    _resultsGroup(settings) {
        const group = new Adw.PreferencesGroup({title: 'Results'});

        group.add(switchRow(settings, {
            key: 'show-calculator',
            title: 'Calculator',
            subtitle: 'Shows the result of math like 2*21+0,5',
        }));
        group.add(switchRow(settings, {
            key: 'show-windows',
            title: 'Open windows',
            subtitle: 'Switch to a window by its title',
        }));
        group.add(switchRow(settings, {
            key: 'show-drives',
            title: 'External drives',
            subtitle: 'Safely remove a drive – type “eject”, “remove” or its name',
        }));

        this._addWebSearch(group, settings);

        // Which apps and folders GNOME searches (Files, Settings, …)
        const sources = new Adw.ActionRow({
            title: 'Search locations and apps',
            subtitle: 'Opens GNOME Settings → Search, shared with the Activities overview',
            activatable: true,
        });
        sources.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
        sources.connect('activated', () => {
            try {
                Gio.Subprocess.new(['gnome-control-center', 'search'],
                    Gio.SubprocessFlags.NONE);
            } catch (e) {
                logError(e, 'quick-search prefs: opening Settings');
            }
        });
        group.add(sources);
        return group;
    }

    _addWebSearch(group, settings) {
        const combo = new Adw.ComboRow({
            title: 'Web search',
            subtitle: 'The last row of the results',
            model: Gtk.StringList.new([...ENGINES.map(([name]) => name), 'Custom…']),
        });
        const custom = new Adw.EntryRow({
            title: 'Custom search URL (%s = what you typed)',
            show_apply_button: true,
        });

        const sync = () => {
            const url = settings.get_string('web-search-url');
            const index = ENGINES.findIndex(([, engineUrl]) => engineUrl === url);
            const selected = index >= 0 ? index : CUSTOM;
            if (combo.selected !== selected)
                combo.selected = selected;
            custom.visible = selected === CUSTOM;
            if (selected === CUSTOM && custom.text !== url)
                custom.text = url;
        };
        sync();

        combo.connect('notify::selected', () => {
            if (combo.selected === CUSTOM) {
                custom.visible = true;
                custom.grab_focus();
                return;
            }
            custom.visible = false;
            settings.set_string('web-search-url', ENGINES[combo.selected][1]);
        });

        custom.connect('apply', () => {
            const url = custom.text.trim();
            const valid = /^https?:\/\/\S+$/.test(url) && url.includes('%s');
            if (valid) {
                custom.remove_css_class('error');
                settings.set_string('web-search-url', url);
            } else {
                custom.add_css_class('error');
            }
        });

        const changedId = settings.connect('changed::web-search-url', sync);
        combo.connect('destroy', () => settings.disconnect(changedId));

        group.add(combo);
        group.add(custom);
    }

    _shortcutGroup(settings, window) {
        const group = new Adw.PreferencesGroup({title: 'Keyboard'});

        const row = new Adw.ActionRow({
            title: 'Open Quick Search',
            subtitle: 'Click to change',
            activatable: true,
        });
        const label = new Gtk.ShortcutLabel({
            disabled_text: 'Disabled',
            valign: Gtk.Align.CENTER,
        });
        const sync = () => {
            label.accelerator = settings.get_strv('toggle-search')[0] ?? '';
        };
        sync();
        const changedId = settings.connect('changed::toggle-search', sync);
        row.connect('destroy', () => settings.disconnect(changedId));

        row.add_suffix(label);
        row.connect('activated', () => this._captureShortcut(settings, window));
        group.add(row);
        return group;
    }

    // "Press the new shortcut" dialog
    _captureShortcut(settings, window) {
        // Disable our shortcut while waiting for keys, otherwise the Shell
        // would catch it first and open the search box.
        const previous = settings.get_strv('toggle-search');
        let changed = false;
        settings.set_strv('toggle-search', []);

        const status = new Adw.StatusPage({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            title: 'Press the new shortcut',
            description: 'Esc cancels · Backspace disables the shortcut',
            css_classes: ['compact'],
        });
        const reset = new Gtk.Button({
            label: 'Reset to Super+Space',
            halign: Gtk.Align.CENTER,
            css_classes: ['pill'],
        });
        status.child = reset;

        // Header bar with a close button; the height fits the content
        const view = new Adw.ToolbarView({content: status});
        view.add_top_bar(new Adw.HeaderBar({show_title: false}));
        const dialog = new Adw.Dialog({
            title: 'Shortcut',
            content_width: 440,
            child: view,
        });

        const finish = value => {
            changed = true;
            if (value === null)
                settings.reset('toggle-search');
            else
                settings.set_strv('toggle-search', value);
            dialog.close();
        };
        reset.connect('clicked', () => finish(null));

        // CAPTURE: get keys before the dialog's button (Enter would press it)
        const keys = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        keys.connect('key-pressed', (_controller, keyval, keycode, state) => {
            const mods = state & Gtk.accelerator_get_default_mod_mask();

            if (mods === 0 && keyval === 0xff1b) {         // Escape
                dialog.close();
                return true;
            }
            if (mods === 0 && keyval === 0xff08) {         // BackSpace
                finish([]);
                return true;
            }
            // A lone Shift/Ctrl/Super is not a shortcut yet
            if (!Gtk.accelerator_valid(keyval, mods))
                return true;
            // A plain letter without a modifier would block typing
            const isFunctionKey = keyval >= 0xffbe && keyval <= 0xffe0;   // F1–F35
            if (mods === 0 && !isFunctionKey)
                return true;

            finish([Gtk.accelerator_name_with_keycode(null, keyval, keycode, mods)]);
            return true;
        });
        dialog.add_controller(keys);

        dialog.connect('closed', () => {
            if (!changed)
                settings.set_strv('toggle-search', previous);
        });
        dialog.present(window);
    }

    _resetGroup(settings) {
        const group = new Adw.PreferencesGroup();
        const reset = new Adw.ButtonRow({
            title: 'Restore defaults',
            start_icon_name: 'edit-undo-symbolic',
        });
        reset.connect('activated', () => RESETTABLE.forEach(key => settings.reset(key)));
        group.add(reset);
        return group;
    }
}
