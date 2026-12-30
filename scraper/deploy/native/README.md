# Searchcord native applications

Download the archive for your system from [GitHub Releases](https://github.com/k0shir0/searchcord/releases/latest).

## Features by operating system

✅ Included · ❌ Unavailable in the native build

| Feature | Windows (x64) | Linux (x64) | macOS (Apple silicon) |
| --- | :---: | :---: | :---: |
| Browser-based collector | ✅ | ✅ | ✅ |
| Channel and thread discovery | ✅ | ✅ | ✅ |
| Channel, thread, and DM history collection | ✅ | ✅ | ✅ |
| Pause and resume collection across restarts | ✅ | ✅ | ✅ |
| Fast scrape mode | ✅ | ✅ | ✅ |
| Live monitoring | ✅ | ✅ | ✅ |
| Archive observed message edits and deletions | ✅ | ✅ | ✅ |
| Local media cache | ✅ | ✅ | ✅ |
| Compact media storage | ✅ | ✅ | ✅ |
| Extended profile collection | ✅ | ✅ | ✅ |
| Invite queues | ✅ | ✅ | ✅ |
| DM cleanup | ✅ | ✅ | ✅ |
| Multiple saved Discord accounts | ✅ | ✅ | ✅ |
| Encrypted credential vault | ✅ | ✅ | ✅ |
| Credential vault bound to the Windows user (DPAPI) | ✅ | ❌ | ❌ |
| Archive message cleanup | ✅ | ✅ | ✅ |
| Filtered message search with pagination | ✅ | ✅ | ✅ |
| Saved profiles and archived activity | ✅ | ✅ | ✅ |
| Activity charts and rankings | ✅ | ✅ | ✅ |
| ChatML export | ✅ | ✅ | ✅ |
| Standalone read-only search viewer | ✅ | ✅ | ✅ |
| Open standard v9–11 and compact v12 collections in the viewer | ✅ | ✅ | ✅ |
| Open packed v101 snapshots in the viewer | ✅ | ✅ | ✅ |
| Export search snapshots with optional media | ✅ | ✅ | ✅ |
| Build a standalone viewer folder | ✅ | ✅ | ✅ |
| Choose a custom archive location | ✅ | ✅ | ✅ |
| Configure the host and port | ✅ | ✅ | ✅ |
| Open the browser when the collector is ready | ✅ | ✅ | ✅ |
| Start the collector with `--no-browser` | ✅ | ✅ | ✅ |
| Legacy archive migration and recovery backups | ✅ | ✅ | ✅ |
| Included `.bat` launchers | ✅ | ❌ | ❌ |
| Included GitHub Releases updater | ✅ | ❌ | ❌ |

## Start or update Searchcord

### Windows

Extract the full ZIP and open **Start Searchcord**. Your browser opens when the
archive is ready. To browse an archive separately, open **Start Searchcord Search**
and visit <http://127.0.0.1:8001>.

To update, close both apps and open **Update Searchcord**. It checks GitHub
Releases and installs a newer version when available. Your archive, cached media
and saved accounts stay in place. Keep the launchers and the `app` folder together.

For the first upgrade from an older Windows setup, close Searchcord and extract
the release into your existing Searchcord folder. Open **Start Searchcord** from
there. The launchers keep using the default data folder or the path in
`SEARCHCORD_DATA_DIR`.

### Linux and macOS

Extract the archive for your system. From the extracted folder, run
`./searchcord` for the collector or `./searchcord-search` for the read-only viewer.

## Custom archives and command-line tools

Archives can stay in their existing folders. On Windows, pass the same absolute
path arguments to the launchers for the collector and viewer.

```sh
./searchcord --data-dir /absolute/path/to/collection-folder
./searchcord-search --db /absolute/path/to/archive.db
./searchcord-snapshot /absolute/source.db /absolute/new-snapshot.db --with-media
./searchcord-package-search /absolute/new-viewer-folder
```

The collector defaults to <http://127.0.0.1:8000> and the viewer to
<http://127.0.0.1:8001>. Pass `--host` or `--port` to change the binding. Use
`--no-browser` to start the collector without opening a browser tab.
See the [user guide](../../../README.md#users-guide) for media download options.

Use the same host and port for the collector UI and API.

The collector and viewer resolve relative archive paths beside the executable.
The snapshot CLI resolves relative input, output and report paths from the
current working directory. Its destination filesystem must support hard links. The
packaged Windows launchers resolve them beside the launchers and default to
`data/searchcord.db`.

Clearing an archive keeps the adjacent `media` folder. Sibling archives,
including compact copies, share it. To remove cached media separately, close
Searchcord, back up the folder and check every sibling archive first. Removing
the folder removes local media for all of them. Remote links may expire.

The viewer can read standard v9–11 and compact v12 collections, plus read-only
v101 snapshots. For compatibility with collectors that predate v12, use
a standard archive for collection. Export snapshots to a new destination.
If media export or report writing fails after publication, the CLI exits with
an error and prints the usable snapshot path. A failed cleanup can leave a
`.building` file beside the snapshot.

ChatML downloads fail if the archive read fails or the collector shuts down
during transfer. Retry the export once the collector can read the archive.

## Compact a collection

Open **Settings → Database → Compact archive**, then confirm **Create compact
copy**. Searchcord creates a writable v12 database beside the current v11 file.
When the copy is ready, the dialog shows the measured sizes and the new path.
Keep Searchcord running and leave space for the copy and temporary index files.
Pause collection first if you want the copy to include all of your latest work.

The converter preserves message IDs, full payloads, edit history, deletion
records, attachment links, profiles, and scrape progress. It rebuilds the
search index and checks the new file against the source. The original stays
in place.

Use `--compact-to` to choose a destination from the command line.

1. Pause collection and close Searchcord so the copy includes your latest work.
2. Choose a new filename in an existing directory with room for the copy
   and temporary index files. Use absolute paths.
3. Run the converter and wait for the verified message count.

```sh
./searchcord --db /data/searchcord.db --compact-to /data/compact.db
./searchcord-search --db /data/compact.db
```

Check the copy in the viewer. To continue collecting there, start
`./searchcord --db /data/compact.db` and use that same path on future launches.
The default location does not change. Writes to either file stay in that file.
Keep the original until you have verified the switch.

Use the matching collector, viewer and snapshot exporter. Earlier builds
cannot open v12. The compact format stores full JSON in compressed blocks.
Direct SQL tools can read the searchable rows, but the payload views need
Searchcord's decoder. The command leaves the media folder and credential
vault alone. The default vault follows the database path, so a new path
may require signing in again.

## Archive recovery

1. Stop the legacy Python app before opening its archive with the native collector.
2. Back up the archive and its media along with the external credential vault and
   any associated key. A Windows DPAPI vault requires the Windows user who created it.
3. To roll back a schema upgrade, restore the archive and vault copies before
   opening them with the previous app.

An upgrade can create an additional recovery backup beside the database. Keep
older archives and backups private because they can contain saved credentials.

Recovered scrape jobs stay paused until you resume them with the original account.
Invite queues and results clear when the collector restarts, but the remaining
join cooldown still applies. Select a joined or failed invite name to remove just
that local result. Check interrupted joins in Discord before retrying. Run one
collector per archive.

The applications bind to loopback by default and have no built-in login. A
hosted viewer needs access control and HTTPS provided by its host.

[Project README](https://github.com/k0shir0/searchcord#readme)
