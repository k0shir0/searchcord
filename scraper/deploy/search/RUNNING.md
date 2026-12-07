# Searchcord read-only viewer

The viewer searches an existing archive without a Python runtime or Discord token.

## Start the viewer

```sh
./searchcord-search --db /absolute/path/to/archive.db
```

On Windows, pass the same arguments to **Start Searchcord Search.bat** from the
full application ZIP or **start-search.bat** from a standalone viewer folder.

Open <http://127.0.0.1:8001>. Pass `--host` or `--port` to change the binding.
By default, the viewer reads `data/searchcord.db` beside the executable or, in
the full Windows ZIP, beside the launchers. Override the location with `--db`,
`--data-dir`, or `SEARCHCORD_DATA_DIR`.

## Supported archives

- The viewer reads standard v9 and v10 archives and packed v101 snapshots.
- Use `--snapshot` only with an offline copy that has no active write-ahead log (WAL).
- Copy the exported media folder beside its database to retain available
  attachments and saved profile pictures.

The viewer never upgrades or writes to the archive.

## Run with Docker

Run these commands from a standalone viewer folder containing the statically
linked Linux `searchcord-search` binary.

```sh
docker build -t searchcord-search .
docker run --rm -p 8001:8001 -v /absolute/archive-folder:/app/data:ro searchcord-search
```

The mounted folder must contain `searchcord.db`. The image runs as a non-root
user and starts the viewer in snapshot mode.

## Hosting and archive updates

Keep archives private. The viewer has no built-in login. A hosted deployment
needs access control and HTTPS provided by its host.

To update the archive used by the viewer, export to a new file and restart the
viewer with that file. Retain the previous file for rollback.
