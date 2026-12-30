<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="scraper/static/brand/searchcord-logo-dark.png">
    <img src="scraper/static/brand/searchcord-logo.png" alt="SearchCord" width="660">
  </picture>
</p>

<p align="center">Archive Discord messages. Search them locally.</p>

<p align="center">
  <a href="https://github.com/k0shir0/searchcord/releases"><img src="https://img.shields.io/github/downloads/k0shir0/searchcord/total?label=downloads&amp;color=2ea776" alt="GitHub release downloads"></a>
  <a href="https://github.com/k0shir0/searchcord/blob/main/Cargo.toml"><img src="https://img.shields.io/badge/written_in-Rust-de5b37?logo=rust&amp;logoColor=white" alt="Written in Rust"></a>
  <a href="https://github.com/k0shir0/searchcord/releases/latest"><img src="https://img.shields.io/github/v/release/k0shir0/searchcord?label=release&amp;color=4078c0" alt="Latest GitHub release"></a>
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#search-only">Search only</a> ·
  <a href="#your-data">Your data</a> ·
  <a href="#release-timeline">Release timeline</a>
</p>

## Get Started Installing Searchcord

1. Download the package for your system from [GitHub Releases](https://github.com/k0shir0/searchcord/releases/latest).
2. On Windows, extract the ZIP to a folder and open **Start Searchcord**. Your browser opens when the archive is ready.
3. To update, close both Searchcord apps and open **Update Searchcord** in the same folder. Your archive, media and saved accounts stay in place.

If you already use Searchcord on Windows, close it and extract the latest release
into your existing Searchcord folder. Open **Start Searchcord** from there.

See the [operating guide](scraper/deploy/native/README.md) for Linux, macOS, and
existing archives in a custom location.

For a Git checkout on Windows, use **Update Searchcord.bat** in the repository
root to pull and rebuild the current branch. See the
[build guide](scraper/deploy/native/BUILD.md) for prerequisites and the development branch.

## Users Guide

Collection requires a Discord token. Read the [use warning in the license](LICENSE)
before collecting data. Get your discord token [here](https://gist.github.com/MarvNC/e601f3603df22f36ebd3102c501116c6) in the browser.

1. Open **Settings**, name your Discord token and select **save & use token**. The collector reconnects with the selected token each time you open or reload it. If the connection fails, select **connect Discord** in **Scrape** to retry or choose another account in **Settings**.
2. In **Scrape**, queue channels or direct messages and select **start scraping**. Leave the message limit blank to collect full history. If you clear the queue, use **Undo** to restore it before making another queue change.
3. In **Browse**, focus the search field to reveal filters for server, channel, author and date. Click an author in the results to see their saved profile.

Results appear while Searchcord counts matches in the background. In Browse and
Search only, use the page numbers below the results or select **…**, type a page
number in its place, and press Enter. The next page starts loading as you
approach the bottom. If Searchcord needs to check the archive in chunks, use
**Search older** to continue.

Profiles start loading archived server activity as soon as you open them. The collector rebuilds its author index once on the first start after this update, which may take longer on large archives.
4. In **Stats**, choose **All servers** or find an archived server by name or ID. Use
   **Search messages in this server** to open Browse across the server's full archive,
   or select a contributor, channel, day or month to filter the results.

You can pause a scrape and resume from the last saved page. After restarting
Searchcord, select the original saved account to resume a paused job.
**Scan & scrape** adds newly found channels to the end of the current scrape
for the same account. A paused scrape stays paused.

To reduce data use, set **Settings → Media downloads → Keep links only**.
Searchcord keeps archiving messages and attachment links, skips new media
downloads, and keeps media already saved locally. The setting applies to the
current archive and persists across restarts. Downloads already in progress may
finish, and viewing uncached media can still use data. Discord attachment links
can expire.

To skip media downloads for one run, launch with `--links-only` or set
`SEARCHCORD_MEDIA_MODE=none` before starting the collector. Either override locks
the web setting for that run and preserves the saved archive preference.

Enable **Fetch extended profiles** in the collection queue to save each user's
extended profile before fetching the next message page.
Enable the **Fast scrape** bolt in the collection queue before starting a job to
shorten Searchcord's waits between requests and the break after every 100
successful requests by 70%. The collection queue shows a countdown in seconds
during each mandatory break. Discord rate limits still apply.

Selecting a server shows message channels the active account can view and read.
Channel checks run without the collector's built-in pacing delay and honor
Discord's rate limits.

To index a server's profiles, select it in **Scrape** and choose **Index Profiles**
alongside the scrape options once the collection queue has a channel or conversation.
The selected account needs Manage Server permission.
The index records usernames and display names for that server and can lag recent
joins. A failed refresh keeps the previous index. Profile indexes are stored in
the collector archive and are excluded from search-only snapshots.

When a scrape sees a new username or display name, Browse uses it for older
messages from the same Discord account. A server nickname applies to messages
from that server once Discord provides it on a message or through Index
Profiles. Rebuild an existing search snapshot to include newer names.
Use an updated Searchcord build to open a collector archive after this upgrade.
If you return to an older collector, open a copy made before the upgrade.

Use **/** to focus message search.


## Search only

On Windows, open **Start Searchcord Search** and visit <http://127.0.0.1:8001>.
You can search an existing archive without connecting a Discord account.

See the [viewer guide](scraper/deploy/search/RUNNING.md) for custom archives and hosting.

## Your data

The default archive is in the **data** folder. Saved tokens are encrypted and
stored separately. Keep archives private and share only data you are entitled
to share.

Use **Settings → Database → Compact archive** to
[create a writable compact copy](scraper/deploy/native/README.md#compact-a-collection)
of a v11 archive and compare the database sizes. The copy keeps message history
and attachment links. Older builds cannot open the new format.
Select **Database** in Settings or the saved copy's path to show the file in
your file manager. Double-click the saved path to copy it.

Use **Settings → Remove a saved token** to delete one credential. If you remove
the active token, Searchcord selects the first remaining token.

## Release timeline

**First dataset release:** SearchCord’s first dataset will be released once the archive reaches 25 million messages.

Searchcord versions have three parts. The first is for major changes, additions,
or features. The second is for smaller features, large bug fixes, or design
changes. The third is for small fixes, product and UI changes, or optimizations.

Major milestones by the date they reached `main` (America/Chicago).

| Date | Update |
| --- | --- |
| 2026-12-30 | Added server-specific Stats, writable archive compaction, profile indexing, collection and export fixes, and faster stable search. [v1.0.2](https://github.com/k0shir0/searchcord/releases/tag/v1.0.2) |
| 2026-11-28 | Restored the original Browse interactions, added numbered search pages, and sped up archive search. [v1.0.1](https://github.com/k0shir0/searchcord/releases/tag/v1.0.1) |
| 2026-11-07 | First stable Rust release. Added prebuilt Windows, Linux and macOS downloads and Windows x64 updates. [v1.0.0](https://github.com/k0shir0/searchcord/releases/tag/v1.0.0) |
| 2026-11-05 | The collector, search viewer and archive tools moved to Rust. Existing archives and the browser interface carry forward. Live monitoring now recovers paused after a restart. [#27](https://github.com/k0shir0/searchcord/pull/27) |
| 2026-11-05 | Added compact image storage, geometric avatars and tools to shrink an existing media cache. [#8](https://github.com/k0shir0/searchcord/pull/8) |
| 2026-10-11 | Collection queues stay tied to the selected account when switching tokens. [#4](https://github.com/k0shir0/searchcord/pull/4) |
| 2026-10-10 | Scrape progress reflects messages saved to the archive, and stopping preserves the saved progress. [#5](https://github.com/k0shir0/searchcord/pull/5) |
| 2026-10-09 | Added invite queues, automatic channel and thread discovery, and pause and resume across reloads or restarts. The archive keeps observed edits and deletions, caches media locally and protects saved tokens in an encrypted vault. [Collection](https://github.com/k0shir0/searchcord/commit/9b497d1) [Archive](https://github.com/k0shir0/searchcord/commit/1c9363c) |
| 2026-10-07 | Added portable Windows launchers and a way to remove all saved tokens. [#2](https://github.com/k0shir0/searchcord/pull/2) |
| 2026-10-02 | Search pages load faster on large archives. The read-only viewer can run as a standalone Docker service. [#1](https://github.com/k0shir0/searchcord/pull/1) |
| 2026-09-30 | Added compact search snapshots that can be shared without saved credentials. [Commit](https://github.com/k0shir0/searchcord/commit/e5a7935) |
| 2026-09-28 | Added a separate read-only viewer, saved profile cards and collection of missing profile details. [Viewer](https://github.com/k0shir0/searchcord/commit/844f0cb) [Profiles](https://github.com/k0shir0/searchcord/commit/cf4dea7) |
| 2026-09-26 | Added multiple saved Discord accounts, archive cleanup with confirmation, and server and contributor rankings. [Accounts](https://github.com/k0shir0/searchcord/commit/c32e670) [Rankings](https://github.com/k0shir0/searchcord/commit/4db997b) |
| 2026-09-25 | Reduced archive disk usage and added compressed recovery backups. [Commit](https://github.com/k0shir0/searchcord/commit/bb9f4bd) |
| 2026-09-24 | Brought collection tools into one workspace and expanded interactive activity charts. [Commit](https://github.com/k0shir0/searchcord/commit/2695a19) |
| 2026-09-23 | Introduced the current search layout and filters, resumable scraping and DM message cleanup. [Commit](https://github.com/k0shir0/searchcord/commit/7e89725) |
| 2026-07-23 | Replaced the original scripts with a web app for search, collection, live monitoring and ChatML export. [Commit](https://github.com/k0shir0/searchcord/commit/80df94c) |
| 2025-09-20 | First Discord scraper and archive search scripts. [Scraper](https://github.com/k0shir0/searchcord/commit/2c4f19a) [Search](https://github.com/k0shir0/searchcord/commit/4aab66b) |

## License

[MIT, with a wrongful use warning](LICENSE).
