param(
  [string]$OutputPath
)

$ErrorActionPreference = "Stop"
$root = $PSScriptRoot

if ([string]::IsNullOrWhiteSpace($OutputPath)) {
  $OutputPath = Join-Path $root "campaign.zip"
} elseif (-not [System.IO.Path]::IsPathRooted($OutputPath)) {
  $OutputPath = Join-Path $root $OutputPath
}

$OutputPath = [System.IO.Path]::GetFullPath($OutputPath)
$outputDirectory = Split-Path -Parent $OutputPath
if (-not (Test-Path -LiteralPath $outputDirectory -PathType Container)) {
  throw "Output directory does not exist: $outputDirectory"
}

$requiredFiles = @(
  "app.js",
  "server.cjs",
  "campaign-storage.cjs",
  "index.html",
  "vite.config.js",
  "campaign-builder.html",
  "campaign-auth.js",
  "campaign-config.js",
  "campaign-delivery.js",
  "Logo.svg",
  "preferences.html",
  "package.json",
  "package-lock.json",
  "README-Outlook-setup.md"
)
$staging = Join-Path ([System.IO.Path]::GetTempPath()) ("landstar-production-" + [guid]::NewGuid().ToString("N"))
$temporaryZip = Join-Path $outputDirectory (".campaign-" + [guid]::NewGuid().ToString("N") + ".zip")

foreach ($file in $requiredFiles) {
  if (-not (Test-Path -LiteralPath (Join-Path $root $file) -PathType Leaf)) {
    throw "Required production file is missing: $file"
  }
}
if (-not (Test-Path -LiteralPath (Join-Path $root "site") -PathType Container)) {
  throw "Run npm run build before creating the production package."
}
if (-not (Test-Path -LiteralPath (Join-Path $root "public") -PathType Container)) {
  throw "Required public assets directory is missing."
}

New-Item -ItemType Directory -Path $staging | Out-Null
try {
  foreach ($file in $requiredFiles) {
    Copy-Item -LiteralPath (Join-Path $root $file) -Destination $staging
  }
  Copy-Item -LiteralPath (Join-Path $root "public") -Destination $staging -Recurse
  Copy-Item -LiteralPath (Join-Path $root "site") -Destination $staging -Recurse
  Add-Type -AssemblyName System.IO.Compression
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zipStream = [System.IO.File]::Open($temporaryZip, [System.IO.FileMode]::CreateNew)
  try {
    $archive = [System.IO.Compression.ZipArchive]::new(
      $zipStream,
      [System.IO.Compression.ZipArchiveMode]::Create
    )
    try {
      $stagingRoot = [System.IO.Path]::GetFullPath($staging).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar
      )
      Get-ChildItem -LiteralPath $staging -File -Recurse | ForEach-Object {
        $relativePath = $_.FullName.Substring($stagingRoot.Length).TrimStart(
          [System.IO.Path]::DirectorySeparatorChar,
          [System.IO.Path]::AltDirectorySeparatorChar
        )
        $entryName = $relativePath.Replace("\", "/")
        [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile(
          $archive,
          $_.FullName,
          $entryName,
          [System.IO.Compression.CompressionLevel]::Optimal
        )
      }
    } finally {
      $archive.Dispose()
    }
  } finally {
    $zipStream.Dispose()
  }
  $archive = [System.IO.Compression.ZipFile]::OpenRead($temporaryZip)
  try {
    $archiveEntries = @($archive.Entries | ForEach-Object { $_.FullName })
    foreach ($file in @("package.json", "app.js", "campaign-storage.cjs", "index.html", "vite.config.js")) {
      if ($archiveEntries -notcontains $file) {
        throw "Production package is missing root-level file: $file"
      }
    }
    if ($archiveEntries | Where-Object { $_.Contains("\") }) {
      throw "Production package contains nonstandard backslash-separated ZIP paths."
    }
  } finally {
    $archive.Dispose()
  }
  Move-Item -LiteralPath $temporaryZip -Destination $OutputPath -Force
  Write-Output "Created production package: $OutputPath"
} finally {
  if (Test-Path -LiteralPath $temporaryZip) {
    Remove-Item -LiteralPath $temporaryZip -Force
  }
  if (Test-Path -LiteralPath $staging) {
    Remove-Item -LiteralPath $staging -Recurse -Force
  }
}
