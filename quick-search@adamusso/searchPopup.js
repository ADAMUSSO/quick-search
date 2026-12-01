// SPDX-License-Identifier: GPL-2.0-or-later
//
// The floating Spotlight-style search box.
//
// Structure:
//   SearchPopup (whole stage, catches clicks outside the panel)
//   └ _monitorBox (exactly on the monitor in use)
//       ├ _backdrop (dimmed background)
//       │   └ _snapshot (one-off blurred screenshot)
//       └ _panel (translucent "glass"; the background behind it is
//                 blurred, so it looks frosted, rounded corners included)
//           ├ search entry row
//           ├ results (calculator card / rows)
//           └ footer with the action and its keys
//
// The blur is not live: Shell.BlurEffect in BACKGROUND mode re-reads the
// framebuffer on every redraw (even a cursor blink) and flickered on partial
// redraws. Instead the screen is captured once on open (without the panel,
// at half resolution: enough for a blur and ~4x less memory), the static
// snapshot is blurred and dropped on close.
//
// Results come from the same sources as the GNOME overview: the
// AppSearchProvider (apps and system actions like Power Off or Lock) and
// the D-Bus search providers (Files, Settings, Characters, Clocks…), so they
// follow the Search settings. On top of that: a calculator, open windows,
// safely removing external drives (drives.js) and a web search.
//
// The panel opens compact (entry only). On the first typed character it
// grows once to a fixed height and keeps it, so late results do not move it.
// Rows that stay for the new query are reused (not removed from the
// container), so the selected result does not flicker while typing.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gio from 'gi://Gio';
import Meta from 'gi://Meta';
import Mtk from 'gi://Mtk';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as AppDisplay from 'resource:///org/gnome/shell/ui/appDisplay.js';
import * as RemoteSearch from 'resource:///org/gnome/shell/ui/remoteSearch.js';
import * as SystemActions from 'resource:///org/gnome/shell/misc/systemActions.js';
import {ensureActorVisibleInScrollView} from 'resource:///org/gnome/shell/misc/animationUtils.js';

import {evaluate, formatNumber} from './calculator.js';
import {
    driveDescription, driveLabel, matchDrives, removeActionName, safelyRemove,
} from './drives.js';

const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const CALCULATOR_APP = 'org.gnome.Calculator.desktop';

const ROW_ICON = 28;

const MAX_APPS = 5;
const MAX_WINDOWS = 3;
const MAX_REMOTE = 3;

// Do not wake the D-Bus providers (Files…) on every keystroke
const REMOTE_DELAY_MS = 150;

// Animations are short one-off transitions (opacity / scale / translation)
// done by the compositor; no timers or loops. The Shell skips them when
// animations are disabled in Settings.
const OPEN_TIME = 260;      // slide + grow, EASE_OUT_EXPO
const FADE_IN_TIME = 140;
const CLOSE_TIME = 120;
const ROW_IN_TIME = 160;    // late results (Files, Settings…)
const ROW_IN_OFFSET = 6;
const EXPAND_TIME = 200;    // one-off grow on the first character

// The panel starts at a fifth of the monitor height and only grows down
const TOP_FRACTION = 0.2;

const SNAPSHOT_SCALE = 0.5;

// Text that looks like an unfinished expression (digits, operators, parens)
const MATH_IN_PROGRESS = /^[\d\s.,+\-*/^%()×÷·!=]*\d[\d\s.,+\-*/^%()×÷·!=]*$/;

function getTerms(text) {
    text = text.trim();
    return text === '' ? [] : text.split(/\s+/);
}

const HOME = GLib.get_home_dir();

function oneLine(text) {
    return (text ?? '').replace(/\s*\n\s*/g, ' ').trim();
}

// /home/user/Documents -> ~/Documents
function shortenHome(text) {
    if (text === HOME || text.startsWith(`${HOME}/`))
        return `~${text.slice(HOME.length)}`;
    return text;
}

function iconFromGicon(gicon, fallbackName, size) {
    // fallback_icon_name also covers a gicon whose file does not exist
    const params = gicon ? {gicon} : {icon_name: fallbackName};
    return new St.Icon({
        ...params,
        fallback_icon_name: fallbackName,
        icon_size: size,
    });
}

function ellipsized(params) {
    const label = new St.Label(params);
    label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    return label;
}

function keycap(text) {
    return new St.Label({
        text,
        style_class: 'qsearch-keycap',
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export const SearchPopup = GObject.registerClass(
class SearchPopup extends St.Widget {
    /**
     * @param {Gio.Settings} settings
     * @param {string} initialQuery - last query, shown selected
     * @param {function(string)} onClosed - called after the close animation
     *   with the current query; it should destroy the popup
     */
    constructor(settings, initialQuery, onClosed) {
        super({
            name: 'quickSearchPopup',
            reactive: true,
            visible: false,
        });

        this._settings = settings;
        this._initialQuery = initialQuery ?? '';
        this._onClosed = onClosed;
        this._isOpen = false;
        this._grab = null;

        this._terms = [];
        this._query = '';
        this._generation = 0;
        this._cancellable = null;
        this._remoteTimeoutId = 0;
        this._renderLaterId = 0;

        this._sections = new Map();
        this._items = [];
        this._rows = [];
        this._rowCache = new Map();
        this._headerCache = new Map();
        this._expanded = false;
        this._lastCalcValue = null;
        this._selected = -1;
        this._userMoved = false;

        this.add_constraint(new Clutter.BindConstraint({
            source: global.stage,
            coordinate: Clutter.BindCoordinate.ALL,
        }));

        this._buildUi();
        this._setupProviders();

        this._snapshot = null;
        // Settings changed while the box is open apply right away
        this._settings.connectObject('changed', () => this._applyAppearance(), this);
        this._applyAppearance();

        Main.layoutManager.connectObject('monitors-changed',
            () => this.close(), this);

        this.connect('button-press-event', this._onOutsidePress.bind(this));
        this.connect('touch-event', (actor, event) => {
            if (event.type() !== Clutter.EventType.TOUCH_BEGIN)
                return Clutter.EVENT_PROPAGATE;
            return this._onOutsidePress(actor, event);
        });
        this.connect('destroy', this._onDestroy.bind(this));

        Main.layoutManager.uiGroup.add_child(this);
    }

    // ---------------------------------------------------------------- UI

    _buildUi() {
        this._monitorBox = new St.Widget({
            layout_manager: new Clutter.BinLayout(),
        });
        this.add_child(this._monitorBox);

        this._backdrop = new St.Widget({
            style_class: 'qsearch-backdrop',
            x_expand: true,
            y_expand: true,
            // Keep the snapshot off the other monitors
            clip_to_allocation: true,
        });
        this._monitorBox.add_child(this._backdrop);

        this._panel = new St.BoxLayout({
            style_class: 'qsearch-panel',
            orientation: Clutter.Orientation.VERTICAL,
            // BinLayout only honours x_align/y_align with expand
            x_expand: true,
            y_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.START,
            reactive: true,
        });
        this._panel.set_pivot_point(0.5, 0);
        this._monitorBox.add_child(this._panel);

        // Search entry row
        const entryRow = new St.BoxLayout({
            style_class: 'qsearch-entry-row',
            x_expand: true,
        });
        entryRow.add_child(new St.Icon({
            style_class: 'qsearch-entry-icon',
            icon_name: 'edit-find-symbolic',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'qsearch-entry',
            hint_text: 'Search apps, files, settings…',
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            text: this._initialQuery,
        });
        this._entry.clutter_text.connect('text-changed',
            () => this._search(this._entry.get_text()));
        this._entry.clutter_text.connect('key-press-event',
            this._onKeyPress.bind(this));
        entryRow.add_child(this._entry);
        this._panel.add_child(entryRow);

        this._topSeparator = new St.Widget({
            style_class: 'qsearch-separator',
            x_expand: true,
            visible: false,
        });
        this._panel.add_child(this._topSeparator);

        // Results
        this._resultsBox = new St.BoxLayout({
            style_class: 'qsearch-results',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scrollView = new St.ScrollView({
            style_class: 'qsearch-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            // No visible scrollbar; scrolling still works and the faded
            // edge (-st-vfade-offset) hints at more content
            vscrollbar_policy: St.PolicyType.EXTERNAL,
            overlay_scrollbars: true,
            x_expand: true,
            visible: false,
            child: this._resultsBox,
        });
        this._panel.add_child(this._scrollView);

        this._panel.add_child(this._buildFooter());
    }

    // Footer:  🔍 Quick Search            Open Application [Enter] | Close [Esc]
    _buildFooter() {
        this._footer = new St.BoxLayout({
            style_class: 'qsearch-footer',
            x_expand: true,
            visible: false,
        });

        const brand = new St.BoxLayout({
            style_class: 'qsearch-footer-brand',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        brand.add_child(new St.Icon({
            icon_name: 'edit-find-symbolic',
            style_class: 'qsearch-footer-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        brand.add_child(new St.Label({
            text: 'Quick Search',
            style_class: 'qsearch-footer-text',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._footer.add_child(brand);

        this._footerAction = new St.Label({
            style_class: 'qsearch-footer-action',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._footer.add_child(this._footerAction);
        this._footer.add_child(keycap('Enter'));

        this._footer.add_child(new St.Widget({
            style_class: 'qsearch-footer-divider',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        this._footer.add_child(new St.Label({
            text: 'Close',
            style_class: 'qsearch-footer-text',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._footer.add_child(keycap('Esc'));

        return this._footer;
    }

    // Frosted = translucent panel over the blurred snapshot; otherwise an
    // opaque panel over a dimmed background (translucent would be unreadable).
    // Colors are inline styles, which win over stylesheet.css.
    _applyAppearance(forcePlain = false) {
        const frosted = !forcePlain && this._settings.get_boolean('blur-background');
        const dim = this._settings.get_double('background-dim');
        this._frosted = frosted;

        if (frosted) {
            const opacity = this._settings.get_double('panel-opacity');
            this._panel.style = `background-color: rgba(38, 38, 46, ${opacity.toFixed(2)});`;
            // BlurEffect's brightness darkens the snapshot itself
            this._backdrop.style = null;
        } else {
            this._panel.style = 'background-color: rgba(32, 32, 38, 0.97);';
            const alpha = Math.min(0.85, dim + 0.1).toFixed(2);
            this._backdrop.style = `background-color: rgba(0, 0, 0, ${alpha});`;
        }
    }

    // ---------------------------------------------------------- providers

    _setupProviders() {
        this._appSystem = Shell.AppSystem.get_default();
        this._appProvider = new AppDisplay.AppSearchProvider();

        this._searchSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        const reload = () => this._reloadRemoteProviders();
        this._searchSettings.connectObject(
            'changed::disabled', reload,
            'changed::enabled', reload,
            'changed::disable-external', reload,
            'changed::sort-order', reload,
            this);
        this._appSystem.connectObject('installed-changed', reload, this);

        this._reloadRemoteProviders();
    }

    _reloadRemoteProviders() {
        try {
            this._remoteProviders =
                RemoteSearch.loadRemoteSearchProviders(this._searchSettings);
        } catch (e) {
            logError(e, 'quick-search: loading search providers');
            this._remoteProviders = [];
        }
    }

    // -------------------------------------------------------- open/close

    get isOpen() {
        return this._isOpen;
    }

    toggle() {
        if (this._isOpen)
            this.close();
        else
            this.open();
    }

    open() {
        if (this._isOpen)
            return;

        const monitor = Main.layoutManager.focusMonitor ??
            Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;

        this._monitorBox.set_position(monitor.x, monitor.y);
        this._monitorBox.set_size(monitor.width, monitor.height);
        // Not a margin: St resets margins from CSS on every style change
        const top = Math.round(monitor.height * TOP_FRACTION);

        // Set first: remove_all_transitions() below stops a running close
        // animation, whose onStopped would otherwise destroy the popup
        this._isOpen = true;

        this._panel.remove_all_transitions();
        this._backdrop.remove_all_transitions();
        this._panel.opacity = 0;
        this._panel.scale_x = 0.97;
        this._panel.scale_y = 0.97;
        this._panel.translation_y = top - 12;
        this._backdrop.opacity = 0;
        this._snapshot?.destroy();
        this._snapshot = null;

        // Capture the background while hidden, so we are not in it
        if (this._frosted) {
            this.hide();
            this._addSnapshot(monitor);
        }

        Main.layoutManager.uiGroup.set_child_above_sibling(this, null);
        this.show();

        this._grab = Main.pushModal(this, {actionMode: Shell.ActionMode.POPUP});

        this._entry.grab_key_focus();

        // Like on macOS: the last query stays, fully selected, so typing
        // replaces it
        const text = this._entry.get_text();
        this._entry.clutter_text.set_selection(0, text.length);
        this._search(text);

        this._animateIn(top);
    }

    // One snapshot of the monitor (no cursor, without us), blurred once on
    // open; destroyed together with the popup
    _addSnapshot(monitor) {
        let content = null;
        try {
            const rect = new Mtk.Rectangle({
                x: monitor.x,
                y: monitor.y,
                width: monitor.width,
                height: monitor.height,
            });
            // color_state null = the stage's color state, as for normal painting
            content = global.stage.paint_to_content(rect, SNAPSHOT_SCALE,
                null, Clutter.PaintFlag.NO_CURSORS);
        } catch (e) {
            logError(e, 'quick-search: background snapshot');
        }

        if (!content) {
            // No snapshot: use the opaque panel over a dimmed background
            this._applyAppearance(true);
            return;
        }

        const snapshot = new St.Widget({
            width: monitor.width,
            height: monitor.height,
        });
        snapshot.set_content(content);
        snapshot.add_effect(new Shell.BlurEffect({
            mode: Shell.BlurMode.ACTOR,
            radius: this._settings.get_int('blur-radius'),
            brightness: 1 - this._settings.get_double('background-dim'),
        }));
        this._backdrop.add_child(snapshot);
        this._snapshot = snapshot;
    }

    _animateIn(top) {
        // The panel slides down and grows (expo: fast start, soft landing);
        // opacity is quicker so it is readable right away
        this._panel.ease({
            scale_x: 1,
            scale_y: 1,
            translation_y: top,
            duration: OPEN_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_EXPO,
        });
        this._panel.ease({
            opacity: 255,
            duration: FADE_IN_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
        this._backdrop.ease({
            opacity: 255,
            duration: FADE_IN_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    close() {
        if (!this._isOpen)
            return;
        this._isOpen = false;

        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._cancelSearch();

        this._panel.ease({
            opacity: 0,
            scale_x: 0.97,
            scale_y: 0.97,
            translation_y: this._panel.translation_y - 6,
            duration: CLOSE_TIME,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
        });
        this._backdrop.ease({
            opacity: 0,
            duration: CLOSE_TIME,
            mode: Clutter.AnimationMode.EASE_IN_QUAD,
            onStopped: () => {
                // Reopened during the animation: _isOpen is true again
                if (this._isOpen || this._destroyed)
                    return;
                this.hide();
                this._onClosed?.(this._entry.get_text());
            },
        });
    }

    _onOutsidePress(_actor, event) {
        // Use coordinates, not the actor under the pointer, which may be
        // stale on the first click after a move
        const [x, y] = event.get_coords();
        const [px, py] = this._panel.get_transformed_position();
        const [pw, ph] = this._panel.get_transformed_size();
        if (x >= px && x < px + pw && y >= py && y < py + ph)
            return Clutter.EVENT_PROPAGATE;
        this.close();
        return Clutter.EVENT_STOP;
    }

    // ---------------------------------------------------------- keyboard

    _onKeyPress(_actor, event) {
        const sym = event.get_key_symbol();
        const state = event.get_state();
        const ctrl = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;

        switch (sym) {
        case Clutter.KEY_Escape:
            this.close();
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Down:
        case Clutter.KEY_KP_Down:
        case Clutter.KEY_Tab:
            this._move(1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Up:
        case Clutter.KEY_KP_Up:
        case Clutter.KEY_ISO_Left_Tab:
            this._move(-1);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Down:
        case Clutter.KEY_KP_Page_Down:
            this._move(5);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
        case Clutter.KEY_KP_Page_Up:
            this._move(-5);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_ISO_Enter:
            this._activateSelected(state);
            return Clutter.EVENT_STOP;
        }

        if (ctrl && (sym === Clutter.KEY_n || sym === Clutter.KEY_j)) {
            this._move(1);
            return Clutter.EVENT_STOP;
        }
        if (ctrl && (sym === Clutter.KEY_p || sym === Clutter.KEY_k)) {
            this._move(-1);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _move(delta) {
        if (this._items.length === 0)
            return;
        const index = Math.max(0,
            Math.min(this._items.length - 1, this._selected + delta));
        this._userMoved = true;
        this._select(index, true);
    }

    _select(index, scroll) {
        if (index === this._selected)
            return;

        this._rows[this._selected]?.remove_style_pseudo_class('selected');
        this._selected = index;

        const row = this._rows[index];
        if (!row)
            return;
        row.add_style_pseudo_class('selected');
        this._footerAction.text = this._items[index].action ?? 'Open';

        if (!scroll)
            return;
        if (index === 0)
            this._scrollView.vadjustment.ease(0, {duration: 100});
        else
            ensureActorVisibleInScrollView(this._scrollView, row);
    }

    _activateSelected(modifiers) {
        const item = this._items[this._selected];
        if (item)
            this._activate(item, modifiers);
    }

    _activate(item, modifiers) {
        this.close();
        if (Main.overview.visible)
            Main.overview.hide();

        try {
            item.activate(modifiers);
        } catch (e) {
            logError(e, `quick-search: activating ${item.key}`);
        }
    }

    // ------------------------------------------------------------ search

    _cancelSearch() {
        // Results that are still on their way must not render any more
        this._generation++;
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._remoteTimeoutId) {
            GLib.source_remove(this._remoteTimeoutId);
            this._remoteTimeoutId = 0;
        }
    }

    _search(text) {
        this._cancelSearch();

        const terms = getTerms(text);
        this._terms = terms;
        this._query = text.trim();
        this._userMoved = false;
        const gen = ++this._generation;

        if (terms.length === 0) {
            this._sections = new Map();
            this._render({resetScroll: true});
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;

        // Keep the previous Files, Settings… results until new ones arrive,
        // otherwise they would vanish and come back on every keystroke. Each
        // provider replaces or removes its section when it finishes.
        const sections = new Map();
        for (const provider of this._remoteProviders) {
            const old = this._sections.get(provider.id);
            if (old)
                sections.set(provider.id, old);
        }

        // Calculator: an expression goes to the very top (when disabled,
        // GNOME Calculator's own search provider handles math)
        const calculator = this._settings.get_boolean('show-calculator');
        let value = calculator ? evaluate(this._query) : null;
        if (value !== null) {
            this._lastCalcValue = value;
        } else if (calculator && this._lastCalcValue !== null &&
                   MATH_IN_PROGRESS.test(this._query)) {
            // Unfinished expression ("12*3+"): keep the last result so the
            // card does not disappear on every operator
            value = this._lastCalcValue;
        } else {
            this._lastCalcValue = null;
        }
        if (value !== null) {
            sections.set('calc', {title: 'Calculator', items: [this._calcItem(value)]});
            // We have our own calculator; skip GNOME Calculator's duplicate
            sections.delete(CALCULATOR_APP);
        }

        const windows = this._settings.get_boolean('show-windows')
            ? this._searchWindows(terms) : [];
        if (windows.length)
            sections.set('windows', {title: 'Open Windows', items: windows});

        // "eject", "remove", "disk" or the drive's name ("Elements")
        const drives = this._settings.get_boolean('show-drives')
            ? matchDrives(terms).map(drive => this._driveItem(drive)) : [];
        if (drives.length)
            sections.set('drives', {title: 'Drives', items: drives});

        sections.set('web', {title: 'Web', items: [this._webItem(this._query)]});

        // Show the new list at once when the apps are done (local, a few
        // ms). Until then the old list stays, so there is never an
        // intermediate state with only "Search for…" that would jump.
        this._searchProvider(this._appProvider, 'Applications', MAX_APPS,
            terms, cancellable, gen, sections).then(() => {
            if (gen !== this._generation)
                return;
            this._sections = sections;
            this._render({resetScroll: true});
        });

        // The rest only after a short typing pause
        this._remoteTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            REMOTE_DELAY_MS, () => {
                this._remoteTimeoutId = 0;
                for (const provider of this._remoteProviders) {
                    if (value !== null && provider.id === CALCULATOR_APP)
                        continue;
                    this._searchProvider(provider, provider.appInfo.get_name(),
                        MAX_REMOTE, terms, cancellable, gen, sections);
                }
                return GLib.SOURCE_REMOVE;
            });
    }

    // Writes one provider's results to `sections` (or removes its section
    // when it found nothing); a cancelled or outdated search changes nothing
    async _searchProvider(provider, title, max, terms, cancellable, gen, sections) {
        let items = [];
        try {
            let ids = await provider.getInitialResultSet(terms, cancellable);
            if (gen !== this._generation)
                return;

            if (ids?.length) {
                ids = provider.filterResults(ids, max);
                const metas = await provider.getResultMetas(ids, cancellable);
                if (gen !== this._generation)
                    return;
                items = metas
                    .filter(meta => meta?.id)
                    .map(meta => this._providerItem(provider, meta));
            }
        } catch (e) {
            if (e?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                return;
            logError(e, `quick-search: provider ${provider.id}`);
        }

        if (items.length)
            sections.set(provider.id, {title, provider, items});
        else
            sections.delete(provider.id);

        if (sections === this._sections)
            this._queueRender();
    }

    _appItem(app) {
        return {
            key: `app:${app.get_id()}`,
            kind: 'row',
            title: app.get_name(),
            subtitle: oneLine(app.get_description()),
            badge: app.state === Shell.AppState.RUNNING ? 'Running' : '',
            action: 'Open Application',
            createIcon: size => app.create_icon_texture(size),
            activate: modifiers => {
                // Ctrl+Enter opens a new window even if the app is running
                if (modifiers & Clutter.ModifierType.CONTROL_MASK)
                    app.open_new_window(-1);
                else
                    app.activate();
            },
        };
    }

    _providerItem(provider, meta) {
        const {id} = meta;

        if (provider === this._appProvider && id.endsWith('.desktop')) {
            const app = this._appSystem.lookup_app(id);
            if (app)
                return this._appItem(app);
        }

        if (provider === this._appProvider) {
            // System action: Power Off, Restart, Lock, Log Out…
            return {
                key: `action:${id}`,
                kind: 'row',
                title: meta.name,
                subtitle: 'System action',
                action: 'Run Action',
                createIcon: size => meta.createIcon(size),
                activate: () => SystemActions.getDefault().activateAction(id),
            };
        }

        return {
            key: `${provider.id}:${id}`,
            kind: 'row',
            title: oneLine(meta.name),
            subtitle: shortenHome(oneLine(meta.description)),
            // These arrive later, so they fade in
            fadeIn: true,
            action: `Open in ${provider.appInfo.get_name()}`,
            createIcon: size => meta.createIcon(size) ??
                iconFromGicon(provider.appInfo.get_icon(), 'system-search-symbolic', size),
            activate: () => provider.activateResult(id, this._terms),
        };
    }

    _searchWindows(terms) {
        const needles = terms.map(t => t.toLowerCase());
        const tracker = Shell.WindowTracker.get_default();
        const activeWs = global.workspace_manager.get_active_workspace();
        const items = [];

        for (const win of global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)) {
            if (win.skip_taskbar)
                continue;

            const app = tracker.get_window_app(win);
            const title = win.get_title() ?? '';
            const appName = app?.get_name() ?? '';
            const haystack = `${title} ${appName}`.toLowerCase();
            if (!needles.every(n => haystack.includes(n)))
                continue;

            const ws = win.get_workspace();
            const elsewhere = ws && ws !== activeWs && !win.is_on_all_workspaces();

            items.push({
                key: `win:${win.get_stable_sequence()}`,
                kind: 'row',
                title: title || appName,
                subtitle: title ? appName : '',
                badge: elsewhere ? `Workspace ${ws.index() + 1}` : '',
                action: 'Switch to Window',
                createIcon: size => app?.create_icon_texture(size) ??
                    iconFromGicon(null, 'application-x-executable-symbolic', size),
                activate: () => Main.activateWindow(win),
            });
            if (items.length >= MAX_WINDOWS)
                break;
        }
        return items;
    }

    _driveItem(drive) {
        const action = removeActionName(drive);
        const device = drive.get_identifier(Gio.DRIVE_IDENTIFIER_KIND_UNIX_DEVICE);
        return {
            key: `drive:${device ?? drive.get_name()}`,
            kind: 'row',
            title: `${action} “${driveLabel(drive)}”`,
            subtitle: driveDescription(drive),
            action,
            createIcon: size =>
                iconFromGicon(drive.get_icon(), 'drive-harddisk-usb-symbolic', size),
            // Unmount + power off finishes even after the box closes
            activate: () => safelyRemove(drive),
        };
    }

    _calcItem(value) {
        const result = formatNumber(value);
        return {
            key: 'calc',
            kind: 'calc',
            expression: this._query,
            result,
            action: 'Copy Result',
            activate: () => {
                St.Clipboard.get_default().set_text(
                    St.ClipboardType.CLIPBOARD, result);
            },
        };
    }

    _webItem(query) {
        const template = this._settings.get_string('web-search-url');
        const url = template.includes('%s')
            ? template.replace('%s', encodeURIComponent(query))
            : template + encodeURIComponent(query);

        let host = '';
        try {
            host = GLib.Uri.parse(url, GLib.UriFlags.NONE).get_host()
                ?.replace(/^www\./, '') ?? '';
        } catch {
            // Invalid URL in the settings: just leave out the subtitle
        }

        // Looked up once per popup, not on every keystroke
        this._browser ??= Gio.AppInfo.get_default_for_uri_scheme('https');
        const browser = this._browser;
        return {
            key: 'web',
            kind: 'row',
            title: `Search for “${query}”`,
            subtitle: host,
            action: browser ? `Search in ${browser.get_name()}` : 'Search the Web',
            createIcon: size => iconFromGicon(browser?.get_icon(), 'web-browser-symbolic', size),
            activate: () => {
                Gio.AppInfo.launch_default_for_uri(url,
                    global.create_app_launch_context(0, -1));
            },
        };
    }

    // ---------------------------------------------------------- rendering

    _queueRender() {
        if (this._renderLaterId || this._destroyed)
            return;
        // Results from several providers are rendered once, before the frame
        const laters = global.compositor.get_laters();
        this._renderLaterId = laters.add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._renderLaterId = 0;
            this._render();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sectionOrder() {
        return [
            'calc',
            this._appProvider.id,
            'windows',
            'drives',
            ...this._remoteProviders.map(p => p.id),
            'web',
        ];
    }

    _render({resetScroll = false} = {}) {
        const keepKey = this._userMoved ? this._items[this._selected]?.key : null;

        const actors = [];
        const items = [];
        const rows = [];
        const fresh = new Set();
        const rowCache = new Map();
        const headerCache = new Map();

        for (const id of this._sectionOrder()) {
            const section = this._sections.get(id);
            if (!section?.items.length)
                continue;

            if (section.title) {
                const key = `${id}:${section.title}`;
                const header = this._headerCache.get(key) ?? this._createHeader(section);
                headerCache.set(key, header);
                actors.push(header);
            }

            for (const item of section.items) {
                let row = this._rowCache.get(item.key);
                if (row) {
                    // Same result (or the calculator / web row with new text)
                    row._qsUpdate?.(item);
                } else {
                    row = this._createItemActor(item);
                    if (this._isOpen && item.fadeIn)
                        fresh.add(row);
                }
                row._qsIndex = items.length;
                rowCache.set(item.key, row);
                items.push(item);
                rows.push(row);
                actors.push(row);
            }
        }

        // Only move what changed; rows that stay are not removed from the
        // container, so they keep their selection and style
        this._syncChildren(this._resultsBox, actors);
        for (const [key, row] of this._rowCache) {
            if (!rowCache.has(key))
                row.destroy();
        }
        for (const [key, header] of this._headerCache) {
            if (!headerCache.has(key))
                header.destroy();
        }
        this._rowCache = rowCache;
        this._headerCache = headerCache;
        this._items = items;
        this._rows = rows;

        const hasResults = items.length > 0;
        this._topSeparator.visible = hasResults;
        this._scrollView.visible = hasResults;
        this._footer.visible = hasResults;
        this._setExpanded(hasResults);

        let index = -1;
        if (hasResults) {
            index = 0;
            if (keepKey) {
                const i = items.findIndex(item => item.key === keepKey);
                if (i >= 0)
                    index = i;
                else
                    this._userMoved = false;
            }
        }

        // St does nothing when the pseudo class is unchanged, so the
        // selected row stays highlighted without flicker
        rows.forEach((row, i) => {
            if (i === index)
                row.add_style_pseudo_class('selected');
            else
                row.remove_style_pseudo_class('selected');
        });
        this._selected = index;
        if (index >= 0)
            this._footerAction.text = items[index].action ?? 'Open';

        for (const row of fresh) {
            if (row !== rows[index])
                this._fadeIn(row);
        }

        if (resetScroll && !keepKey)
            this._scrollView.vadjustment.value = 0;
    }

    // Children of `box` in the order of `actors`, with as few moves as possible
    _syncChildren(box, actors) {
        const wanted = new Set(actors);
        for (const child of box.get_children()) {
            if (!wanted.has(child))
                box.remove_child(child);
        }
        actors.forEach((actor, i) => {
            if (actor.get_parent() !== box)
                box.insert_child_at_index(actor, i);
            else if (box.get_child_at_index(i) !== actor)
                box.set_child_at_index(actor, i);
        });
    }

    // Compact panel (entry only) without a query; while typing it grows once
    // to a fixed height and keeps it, so late results do not move it
    _setExpanded(expanded) {
        if (this._expanded === expanded)
            return;
        this._expanded = expanded;

        const view = this._scrollView;
        view.remove_transition('height');
        if (!expanded) {
            view.height = -1;
            return;
        }

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        // Not 0: the vfade effect would get a zero-height framebuffer
        view.height = 1;
        view.ease({
            height: this._settings.get_int('results-height') * scaleFactor,
            duration: EXPAND_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
        });
    }

    // A new row fades in (opacity + paint-time translation only; the layout
    // does not change, so it is cheap)
    _fadeIn(actor) {
        actor.opacity = 0;
        actor.translation_y = ROW_IN_OFFSET;
        actor.ease({
            opacity: 255,
            translation_y: 0,
            duration: ROW_IN_TIME,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    _createHeader(section) {
        const {provider} = section;
        const canLaunch = provider?.canLaunchSearch ?? false;

        const header = new St.Button({
            style_class: 'qsearch-section',
            x_expand: true,
            can_focus: false,
            reactive: canLaunch,
        });
        const box = new St.BoxLayout({x_expand: true});
        header.set_child(box);
        box.add_child(new St.Label({
            text: section.title,
            style_class: 'qsearch-section-title',
            x_expand: true,
        }));

        if (canLaunch) {
            // Clicking the header opens the app with a full search (e.g. Files)
            box.add_child(new St.Label({
                text: 'Show all',
                style_class: 'qsearch-section-more',
            }));
            header.connect('clicked', () => {
                const terms = this._terms;
                this.close();
                provider.launchSearch(terms);
            });
        }
        return header;
    }

    _createItemActor(item) {
        const actor = item.kind === 'calc'
            ? this._createCalcCard(item)
            : this._createRow(item);

        // Follow the mouse only when it really moves, otherwise typing would
        // select whatever row appears under the pointer
        actor.connect('motion-event', () => {
            this._select(actor._qsIndex, false);
            return Clutter.EVENT_PROPAGATE;
        });
        actor.connect('clicked', () => {
            const [, , mods] = global.get_pointer();
            const current = this._items[actor._qsIndex];
            if (current)
                this._activate(current, mods);
        });
        return actor;
    }

    _makeIcon(item, size) {
        let icon = null;
        try {
            icon = item.createIcon(size);
        } catch (e) {
            logError(e, `quick-search: icon for ${item.key}`);
        }
        return icon ?? iconFromGicon(null, 'application-x-executable-symbolic', size);
    }

    // One-line result:  [icon]  Title  description…               badge
    _createRow(item) {
        const row = new St.Button({
            style_class: 'qsearch-row',
            x_expand: true,
            can_focus: false,
        });
        const box = new St.BoxLayout({
            style_class: 'qsearch-row-box',
            x_expand: true,
        });
        row.set_child(box);

        const iconBin = new St.Bin({
            style_class: 'qsearch-row-icon',
            y_align: Clutter.ActorAlign.CENTER,
            child: this._makeIcon(item, ROW_ICON),
        });
        box.add_child(iconBin);

        const title = ellipsized({
            text: item.title,
            style_class: 'qsearch-row-title',
            x_expand: !item.subtitle,
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(title);

        let subtitle = null;
        if (item.subtitle) {
            subtitle = ellipsized({
                text: item.subtitle,
                style_class: 'qsearch-row-subtitle',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            box.add_child(subtitle);
        }

        // The web row has a stable key; only its text changes
        row._qsUpdate = it => {
            title.text = it.title;
            if (subtitle)
                subtitle.text = it.subtitle ?? '';
        };

        if (item.badge) {
            box.add_child(new St.Label({
                text: item.badge,
                style_class: 'qsearch-row-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        return row;
    }

    // Calculator card:   2*21+0,5   →   42.5
    _createCalcCard(item) {
        const card = new St.Button({
            style_class: 'qsearch-calc',
            x_expand: true,
            can_focus: false,
        });
        const box = new St.BoxLayout({
            style_class: 'qsearch-calc-box',
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
        });
        card.set_child(box);

        const column = (value, caption, styleClass) => {
            const col = new St.BoxLayout({
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'qsearch-calc-column',
                y_align: Clutter.ActorAlign.CENTER,
            });
            const label = ellipsized({
                text: value,
                style_class: styleClass,
                x_align: Clutter.ActorAlign.CENTER,
            });
            col.add_child(label);
            col.add_child(new St.Label({
                text: caption,
                style_class: 'qsearch-calc-caption',
                x_align: Clutter.ActorAlign.CENTER,
            }));
            box.add_child(col);
            return label;
        };

        const expression = column(item.expression, 'Expression', 'qsearch-calc-expression');
        box.add_child(new St.Icon({
            icon_name: 'go-next-symbolic',
            style_class: 'qsearch-calc-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        const result = column(item.result, 'Result', 'qsearch-calc-result');

        // The card stays; typing only updates the numbers
        card._qsUpdate = it => {
            expression.text = it.expression;
            result.text = it.result;
        };
        return card;
    }

    // ----------------------------------------------------------- cleanup

    _onDestroy() {
        this._destroyed = true;
        this._snapshot = null;
        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        this._isOpen = false;
        this._cancelSearch();
        if (this._renderLaterId) {
            global.compositor.get_laters().remove(this._renderLaterId);
            this._renderLaterId = 0;
        }
        this._rowCache.clear();
        this._headerCache.clear();
        this._items = [];
        this._rows = [];
        this._sections.clear();
        this._onClosed = null;
        this._remoteProviders = [];
        this._appProvider = null;
        this._searchSettings = null;
        this._browser = null;
    }
});
