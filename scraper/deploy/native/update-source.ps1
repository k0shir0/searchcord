$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..\..\..')
$root = (Get-Location).Path
$running = Get-Process -Name searchcord,searchcord-search -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase) }
if ($running) {
    throw 'Close Searchcord and Searchcord Search from this checkout before updating.'
}
if (-not (Get-Command cargo -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'Cargo is missing. Install Rust and the Windows C++ build tools before updating.'
}

git pull --ff-only --no-rebase --no-autostash
if ($LASTEXITCODE -ne 0) {
    throw 'Git could not fast-forward the current branch from its upstream. See the Git output above.'
}

cargo build --release --locked --target-dir target -p searchcord-collector -p searchcord-viewer -p searchcord-snapshot
if ($LASTEXITCODE -ne 0) {
    throw 'The Searchcord build failed. See the Cargo output above.'
}

Write-Host 'Build complete. Open Start Searchcord or Start Searchcord Search in this folder.'
