# Build Searchcord from source

Install Git, Rust and the system C compiler. On Windows, install the Visual
Studio C++ build tools for the pinned MSVC toolchain.

## Update a Windows checkout

Close Searchcord and Searchcord Search, then run **Update Searchcord.bat** in
the repository root. It fast-forwards the current branch from its Git upstream
and rebuilds the Rust executables, including the embedded HTML, CSS and JS.
It also builds when Git reports that the checkout is already up to date.
Then open **Start Searchcord** or **Start Searchcord Search** from the same folder.

A fresh clone follows the default branch. To update a development checkout,
use a local branch that contains **Update Searchcord.bat** and tracks the
development branch on GitHub.

If Git reports divergent history, resolve it before running the updater again.
The updater uses the checkout's existing archive path and does not install a
GitHub release.

## Build and package manually

Run these commands from the repository root. Cargo uses the pinned Rust
toolchain and lockfile.

```sh
cargo build --release --locked -p searchcord-collector -p searchcord-viewer -p searchcord-snapshot
pwsh -File scraper/deploy/native/package.ps1
```

The package appears in `dist`. On Windows, `Start Searchcord.bat` and
`Start Searchcord Search.bat` at the repository root find the build under
`target/release`.
See the [operating guide](README.md) for direct launch, archive location and
migration instructions.
