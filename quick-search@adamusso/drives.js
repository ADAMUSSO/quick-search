// SPDX-License-Identifier: GPL-2.0-or-later
//
// External drives in the results: "Safely Remove" unmounts all mounted
// partitions and powers the drive off, the same as
//
//     udisksctl unmount -b /dev/sda1 && udisksctl power-off -b /dev/sda
//
// GNOME (gvfs) only offers this for drives plugged in after login; here it
// works whenever udisks can power the drive off. SD cards and optical discs
// (removable media) are ejected instead.
//
// Nothing runs in the background: drives are read only while searching,
// from the shared Gio.VolumeMonitor the Shell keeps anyway.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');
Gio._promisify(Gio.Drive.prototype, 'eject_with_operation');

// Words that show the drives (English and Slovak, without accents)
const KEYWORDS = [
    'eject', 'safely', 'remove', 'unmount', 'unplug', 'drive', 'disk', 'usb',
    'external', 'odpojit', 'odobrat', 'vysunut', 'externy',
];

const MIN_QUERY = 2;

function deaccent(text) {
    return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function volumeLabels(drive) {
    return drive.get_volumes().map(v => v.get_name()).filter(Boolean);
}

/**
 * Display name of a drive: the partition label ("Elements"), else the model.
 *
 * @param {Gio.Drive} drive
 * @returns {string}
 */
export function driveLabel(drive) {
    const labels = volumeLabels(drive);
    return labels.length ? labels.join(', ') : drive.get_name();
}

function isEjectMedia(drive) {
    return drive.is_media_removable() && drive.can_eject();
}

/**
 * External drives that match the query.
 *
 * @param {string[]} terms
 * @returns {Gio.Drive[]}
 */
export function matchDrives(terms) {
    const needles = terms.map(deaccent);
    if (needles.join('').length < MIN_QUERY)
        return [];

    return Gio.VolumeMonitor.get().get_connected_drives().filter(drive => {
        // Skip internal disks (NVMe…) and card readers without a card
        if (!drive.is_removable() && !drive.can_eject())
            return false;
        if (drive.is_media_removable() && !drive.has_media())
            return false;

        const words = deaccent(
            [drive.get_name(), ...volumeLabels(drive), ...KEYWORDS].join(' '))
            .split(/[\s\-_.,]+/);
        return needles.every(n => words.some(w => w.startsWith(n)));
    });
}

/**
 * Subtitle: where it is mounted, or that it is not mounted.
 *
 * @param {Gio.Drive} drive
 * @returns {string}
 */
export function driveDescription(drive) {
    const paths = drive.get_volumes()
        .map(v => v.get_mount()?.get_root().get_path())
        .filter(Boolean);
    const kind = isEjectMedia(drive) ? 'Removable media' : 'External drive';
    return paths.length ? `${kind} · ${paths.join(', ')}` : `${kind} · not mounted`;
}

export function removeActionName(drive) {
    return isEjectMedia(drive) ? 'Eject' : 'Safely Remove';
}

async function run(argv) {
    const proc = Gio.Subprocess.new(argv,
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
    const [output] = await proc.communicate_utf8_async(null, null);
    if (proc.get_successful())
        return;

    const text = (output ?? '').trim();
    if (/DeviceBusy|target is busy/i.test(text))
        throw new Error('It is still in use. Close the apps that have files open on it and try again.');
    // "Error unmounting /dev/sda1: GDBus.Error:…: real message" -> real message
    throw new Error(text.split(': ').pop() || `${argv.slice(0, 2).join(' ')} failed`);
}

function showDone(drive, label) {
    // A short OSD bubble; nothing is left in the notification list
    const monitor = global.display.get_current_monitor();
    Main.osdWindowManager.showOne(monitor, drive.get_icon(),
        `You can unplug “${label}”`, null, null);
}

/**
 * Unmounts all mounted partitions and powers the drive off (or ejects the
 * media). Keeps running after the search box closes; it does not touch it.
 *
 * @param {Gio.Drive} drive
 */
export async function safelyRemove(drive) {
    const label = driveLabel(drive);
    try {
        if (isEjectMedia(drive)) {
            await drive.eject_with_operation(Gio.MountUnmountFlags.NONE, null, null);
        } else {
            const device = drive.get_identifier(Gio.DRIVE_IDENTIFIER_KIND_UNIX_DEVICE);
            if (!device)
                throw new Error('Unknown device');

            for (const volume of drive.get_volumes()) {
                if (!volume.get_mount())
                    continue;
                const partition = volume.get_identifier(Gio.VOLUME_IDENTIFIER_KIND_UNIX_DEVICE);
                if (partition)
                    await run(['udisksctl', 'unmount', '-b', partition]);
            }
            await run(['udisksctl', 'power-off', '-b', device]);
        }
        showDone(drive, label);
    } catch (e) {
        if (e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.FAILED_HANDLED))
            return;
        Main.notifyError(`Can't remove “${label}”`, e.message);
    }
}
