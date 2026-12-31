#!/bin/sh
# Official standalone daemon installer. Keep execution inside main so incomplete
# downloads never run a partially received installation procedure.
main() {
  set -eu
  channel=stable
  runtime=node
  auth=
  e2ee_offer=
  start=true
  replace=false
  no_modify_path=false
  uninstall=false
  uninstall_flags=
  base=${LODY_INSTALL_BASE_URL:-}
  [ -n "$base" ] || base='__LODY_INSTALL_ORIGIN__'
  usage='Usage: install.sh [--channel stable|next|nightly] [--runtime node|rust] [--auth <pairing credential> | --e2ee-offer <pairing command>] [--replace] [--no-start] [--no-modify-path]
       install.sh --uninstall [--purge] [--remove-from-account | --keep-account] [--yes]

Installs the Lody daemon for this user, signs in and starts it.
  --channel   Release channel (default: stable)
  --runtime   Daemon runtime (default: node). rust is an experimental nightly-only single-file
              daemon for macOS and Linux: it is installed under the Lody data directory, starts
              no service or autostart, and leaves PATH and the Node daemon alone
  --auth      Connect this machine with a pairing credential from Lody
  --e2ee-offer  Pair this machine with an encrypted workspace using the command from Lody
  --replace   Stop a running Lody (daemon, desktop app or terminal) without asking
  --no-start  Only install; do not sign in, start or register autostart
  --no-modify-path  Install the lody command without changing PATH or shell profiles
  --uninstall Remove Lody from this machine (same as `lody uninstall`); keeps your data
  --purge     With --uninstall: also delete all Lody data, after confirmation in a terminal'
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --channel) [ "$#" -ge 2 ] || { echo 'Missing channel' >&2; exit 1; }; channel=$2; shift 2 ;;
      --runtime) [ "$#" -ge 2 ] || { echo 'Missing runtime' >&2; exit 1; }; runtime=$2; shift 2 ;;
      --auth) [ "$#" -ge 2 ] || { echo 'Missing pairing credential' >&2; exit 1; }; auth=$2; shift 2 ;;
      --e2ee-offer) [ "$#" -ge 2 ] && [ -n "$2" ] || { echo 'Missing encrypted pairing command' >&2; exit 1; }; e2ee_offer=$2; shift 2 ;;
      --replace) replace=true; shift ;;
      --no-start) start=false; shift ;;
      --no-modify-path) no_modify_path=true; shift ;;
      --uninstall) uninstall=true; shift ;;
      --purge|--remove-from-account|--keep-account|--yes) uninstall_flags="$uninstall_flags $1"; shift ;;
      -h|--help) echo "$usage"; exit 0 ;;
      *) printf 'Unknown option: %s\n\n%s\n' "$1" "$usage" >&2; exit 1 ;;
    esac
  done
  [ "$uninstall" = true ] || [ -z "$uninstall_flags" ] || { echo "$uninstall_flags only applies with --uninstall" >&2; exit 1; }
  [ "$uninstall" != true ] || [ -z "$auth" ] || { echo '--auth cannot be combined with --uninstall.' >&2; exit 1; }
  [ "$uninstall" != true ] || [ -z "$e2ee_offer" ] || { echo '--e2ee-offer cannot be combined with --uninstall.' >&2; exit 1; }
  [ "$start" = true ] || [ -z "$auth" ] || { echo '--auth connects and starts this machine; it cannot be combined with --no-start.' >&2; exit 1; }
  if [ -n "$e2ee_offer" ]; then
    [ -z "$auth" ] || { echo '--e2ee-offer cannot be combined with --auth.' >&2; exit 1; }
    [ "$start" = true ] || { echo '--e2ee-offer pairs and starts this machine; it cannot be combined with --no-start.' >&2; exit 1; }
    case "$e2ee_offer" in *[!A-Za-z0-9_-]*) echo 'Invalid encrypted pairing command; copy it again from Lody.' >&2; exit 1 ;; esac
    [ "${#e2ee_offer}" -le 32768 ] || { echo 'Invalid encrypted pairing command; copy it again from Lody.' >&2; exit 1; }
  fi
  case "$channel" in stable|next|nightly) ;; *) echo 'Unsupported release channel' >&2; exit 1 ;; esac
  case "$runtime" in node|rust) ;; *) echo 'Unsupported runtime; use node or rust' >&2; exit 1 ;; esac
  if [ "$runtime" = rust ]; then
    # The Rust daemon has no service manager, shim or PATH change, so these have nothing to act on.
    [ "$uninstall" != true ] || { echo '--uninstall does not apply to --runtime rust: it installs no service. Stop it with `lody daemon stop` and delete the rust directory under your Lody data directory.' >&2; exit 1; }
    [ "$replace" != true ] || { echo '--replace does not apply to --runtime rust: it never replaces the Node daemon or its service.' >&2; exit 1; }
    [ "$no_modify_path" != true ] || { echo '--no-modify-path does not apply to --runtime rust: it never changes PATH or shell profiles.' >&2; exit 1; }
    [ "$channel" = nightly ] || { echo '--runtime rust is published on the nightly channel only; add --channel nightly.' >&2; exit 1; }
  fi
  case "$base" in https://*) protocols='=https' ;; http://127.0.0.1|http://localhost|'http://[::1]') protocols='=http,https' ;; http://127.0.0.1:*|http://localhost:*|'http://[::1]':*) port=${base##*:}; case "$port" in ''|*[!0-9]*) echo 'Invalid loopback installer origin' >&2; exit 1 ;; esac; protocols='=http,https' ;; *) echo 'Installer origin must use HTTPS' >&2; exit 1 ;; esac
  base=${base%/}
  # stdin is this script when piped from curl; questions go to the terminal instead.
  run_lody() {
    if ( : < /dev/tty ) 2>/dev/null; then "$@" < /dev/tty; else "$@"; fi
  }
  if [ "$uninstall" = true ]; then
    # Prefer the installed program: uninstalling needs no download when it is intact.
    service=${LODY_DATA_DIR:-${HOME:?HOME is not set}/.lody}/daemon-managed/service
    if [ -f "$service" ] && [ -x "$service" ]; then
      # shellcheck disable=SC2086 # fixed option words
      run_lody "$service" uninstall $uninstall_flags
      exit $?
    fi
    echo 'The installed Lody program was not found; downloading the current release to run its uninstall.'
  fi
  case "$(uname -s)" in Darwin) os=darwin ;; Linux) os=linux ;; *) echo 'Use the PowerShell installer on Windows; this OS is unsupported.' >&2; exit 1 ;; esac
  case "$(uname -m)" in x86_64|amd64) arch=x64 ;; arm64|aarch64) arch=arm64 ;; *) echo 'Unsupported CPU architecture' >&2; exit 1 ;; esac
  if [ "$os-$arch" = darwin-x64 ]; then
    # A Rosetta shell reports x86_64 on Apple Silicon. Real Intel Macs may only uninstall.
    if [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || true)" = 1 ]; then
      arch=arm64
    elif [ "$uninstall" != true ]; then
      echo 'Lody no longer supports Intel Macs; it requires a Mac with Apple silicon. An existing installation is left unchanged.' >&2
      exit 1
    fi
  fi
  platform=$os-$arch
  print_missing_lib_help() {
    missing_lib=$1
    is_root=false
    if command -v id >/dev/null 2>&1 && [ "$(id -u 2>/dev/null || echo 1)" = 0 ]; then
      is_root=true
    fi
    pkg_mgr=
    pkg_name=
    if command -v apt-get >/dev/null 2>&1; then
      pkg_mgr=apt-get
      case "$missing_lib" in
        libatomic.so.1) pkg_name=libatomic1 ;;
        libstdc++.so.6) pkg_name=libstdc++6 ;;
      esac
    elif command -v dnf >/dev/null 2>&1; then
      pkg_mgr=dnf
      case "$missing_lib" in
        libatomic.so.1) pkg_name=libatomic ;;
        libstdc++.so.6) pkg_name=libstdc++ ;;
      esac
    elif command -v yum >/dev/null 2>&1; then
      pkg_mgr=yum
      case "$missing_lib" in
        libatomic.so.1) pkg_name=libatomic ;;
        libstdc++.so.6) pkg_name=libstdc++ ;;
      esac
    elif command -v zypper >/dev/null 2>&1; then
      pkg_mgr=zypper
      case "$missing_lib" in
        libatomic.so.1) pkg_name=libatomic1 ;;
        libstdc++.so.6) pkg_name=libstdc++6 ;;
      esac
    elif command -v pacman >/dev/null 2>&1; then
      pkg_mgr=pacman
      pkg_name=gcc-libs
    fi
    echo "Missing required system library: $missing_lib (required by Lody's Node.js runtime)." >&2
    if [ -n "$pkg_mgr" ] && [ -n "$pkg_name" ]; then
      case "$pkg_mgr" in
        apt-get)
          raw_cmd="apt-get update && apt-get install -y $pkg_name"
          sudo_cmd="sudo apt-get update && sudo apt-get install -y $pkg_name"
          ;;
        dnf|yum|zypper)
          raw_cmd="$pkg_mgr install -y $pkg_name"
          sudo_cmd="sudo $raw_cmd"
          ;;
        pacman)
          raw_cmd="pacman -S --needed $pkg_name"
          sudo_cmd="sudo $raw_cmd"
          ;;
      esac
      if [ "$is_root" = true ]; then
        echo 'Install it, then re-run the Lody install command:' >&2
        echo "  $raw_cmd" >&2
      elif command -v sudo >/dev/null 2>&1; then
        echo 'Install it, then re-run the Lody install command:' >&2
        echo "  $sudo_cmd" >&2
      elif command -v su >/dev/null 2>&1; then
        echo 'Install it as root, then re-run the Lody install command:' >&2
        echo "  su -c '$raw_cmd'" >&2
        echo "If you do not have root access, ask your administrator to install $pkg_name, or install via npm with Node.js 22/24/26:" >&2
        echo '  npm install -g lody' >&2
      else
        echo 'Run as root, then re-run the Lody install command:' >&2
        echo "  $raw_cmd" >&2
        echo "If you do not have root access, ask your administrator to install $pkg_name, or install via npm with Node.js 22/24/26:" >&2
        echo '  npm install -g lody' >&2
      fi
    else
      case "$missing_lib" in
        libatomic.so.1) pkg_hint='libatomic1 on Debian/Ubuntu, libatomic on RHEL/Fedora' ;;
        libstdc++.so.6) pkg_hint='libstdc++6 on Debian/Ubuntu, libstdc++ on RHEL/Fedora' ;;
        *) pkg_hint="$missing_lib" ;;
      esac
      echo "Install the system package providing $missing_lib (for example $pkg_hint), then re-run the Lody install command." >&2
    fi
  }
  is_musl_linux() {
    if command -v ldd >/dev/null 2>&1; then
      case "$(ldd --version 2>&1 || true)" in
        *musl*) return 0 ;;
        *) return 1 ;;
      esac
    fi
    for loader in /lib/ld-musl-*.so.1; do
      [ -e "$loader" ] || continue
      case "$arch" in
        x64) [ -e /lib64/ld-linux-x86-64.so.2 ] || [ -e /lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 ] || return 0 ;;
        arm64) [ -e /lib/ld-linux-aarch64.so.1 ] || [ -e /lib/aarch64-linux-gnu/ld-linux-aarch64.so.1 ] || return 0 ;;
      esac
    done
    return 1
  }
  check_linux_prerequisites() {
    if is_musl_linux; then
      echo 'Unsupported Linux C library (musl detected): the standalone Lody installer requires glibc 2.28 or newer.' >&2
      echo 'Install via npm with a compatible Node.js runtime instead:' >&2
      echo '  npm install -g lody' >&2
      exit 1
    fi
  }
  diagnose_linux_runtime_error() {
    err_kind=$(awk '
      /libatomic\.so\.1/ && /cannot open shared object file/ { kind = "libatomic.so.1"; exit }
      /libstdc\+\+\.so\.6/ && /cannot open shared object file/ { kind = "libstdc++.so.6"; exit }
      (/GLIBC_[0-9]/ || /GLIBCXX_[0-9]/) && /not found/ { kind = "glibc"; exit }
      END { if (kind != "") print kind }
    ' "$1" 2>/dev/null || true)
    case "$err_kind" in
      libatomic.so.1|libstdc++.so.6)
        echo '' >&2
        print_missing_lib_help "$err_kind"
        ;;
      glibc)
        echo '' >&2
        echo 'Your Linux system libraries are older than Lody requires (glibc 2.28+ and GLIBCXX_3.4.25+).' >&2
        echo 'Upgrade the OS or install via npm with a compatible Node.js runtime:' >&2
        echo '  npm install -g lody' >&2
        ;;
    esac
  }
  [ "$os" != linux ] || check_linux_prerequisites
  if command -v sha256sum >/dev/null 2>&1; then hash_tool=sha256sum
  elif command -v shasum >/dev/null 2>&1; then hash_tool=shasum
  elif command -v openssl >/dev/null 2>&1; then hash_tool=openssl
  else echo 'A SHA-256 tool (sha256sum, shasum or openssl) is required.' >&2; exit 1; fi
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/lody-install.XXXXXXXX")
  trap 'rm -rf "$tmp"' 0
  trap 'exit 1' 1 2 15
  fetch() {
    curl -fsSL --proto "$protocols" --proto-redir '=https' --connect-timeout 15 --max-time 600 --retry 2 --max-filesize "$3" "$1" -o "$2"
  }
  fail() { echo "$1" >&2; exit 1; }
  sha() {
    case "$hash_tool" in
      sha256sum) sha256sum < "$1" | awk '{print $1}' ;;
      shasum) shasum -a 256 < "$1" | awk '{print $1}' ;;
      openssl) openssl dgst -sha256 "$1" | awk '{print $NF}' ;;
    esac
  }
  metadata_url=$base/api/install/daemon/$channel/$platform
  [ "$runtime" != rust ] || metadata_url=$metadata_url?runtime=rust
  fetch "$metadata_url" "$tmp/release" 131072
  {
    IFS= read -r format || fail 'Incomplete release metadata'
    IFS= read -r product || fail 'Incomplete release metadata'
    IFS= read -r distribution || fail 'Incomplete release metadata'
    IFS= read -r version || fail 'Incomplete release metadata'
    IFS= read -r release_channel || fail 'Incomplete release metadata'
    IFS= read -r release_platform || fail 'Incomplete release metadata'
    IFS= read -r file || fail 'Incomplete release metadata'
    IFS= read -r archive_sha || fail 'Incomplete release metadata'
    IFS= read -r archive_size || fail 'Incomplete release metadata'
    IFS= read -r content_sha || fail 'Incomplete release metadata'
    IFS= read -r content_size || fail 'Incomplete release metadata'
    if IFS= read -r extra; then fail 'Unexpected release metadata'; fi
  } < "$tmp/release"
  artifact_file=daemon.gz
  [ "$runtime" != rust ] || artifact_file=lody.gz
  [ "$format" = LODY-DAEMON-INSTALL-1 ] && [ "$product" = lody-cloud ] && [ "$release_channel" = "$channel" ] && [ "$release_platform" = "$platform" ] && [ "$file" = "$artifact_file" ] || fail 'Release identity mismatch'
  expected_distribution=lody-cloud-daemon
  [ "$channel" != next ] || expected_distribution=lody-cloud-next-daemon
  [ "$runtime" != rust ] || expected_distribution=lody-rs-daemon
  [ "$distribution" = "$expected_distribution" ] || fail 'Release distribution mismatch'
  case "$version" in ''|*[!A-Za-z0-9.-]*|[!0-9]*|*..*) fail 'Invalid release version' ;; esac
  for value in "$archive_sha" "$content_sha"; do
    [ "${#value}" -eq 64 ] || fail 'Invalid SHA-256'
    case "$value" in *[!a-f0-9]*) fail 'Invalid SHA-256' ;; esac
  done
  for value in "$archive_size" "$content_size"; do
    case "$value" in ''|*[!0-9]*|0*) fail 'Invalid release size' ;; esac
    [ "${#value}" -le 10 ] && [ "$value" -le 1073741824 ] || fail 'Oversized release'
  done
  release_base=$base/api/runtimes/$distribution/$version/$platform
  echo "Downloading Lody $version for $platform..."
  fetch "$release_base/$artifact_file" "$tmp/daemon.gz" "$archive_size"
  [ "$(wc -c < "$tmp/daemon.gz" | tr -d ' ')" = "$archive_size" ] && [ "$(sha "$tmp/daemon.gz")" = "$archive_sha" ] || fail 'Downloaded archive failed SHA-256/size verification'
  if [ "$runtime" = rust ]; then
    # Unpack beside the destination so the final rename is atomic and a running or earlier
    # install is replaced only by a verified executable that starts.
    rust_root=${LODY_DATA_DIR:-${HOME:?HOME is not set}/.lody}/rust
    rust_bin=$rust_root/bin/lody
    mkdir -p "$rust_root/bin"
    stage=$(mktemp -d "$rust_root/.install.XXXXXXXX")
    trap 'rm -rf "$tmp" "$stage"' 0
    gzip -dc "$tmp/daemon.gz" > "$stage/lody"
    [ "$(wc -c < "$stage/lody" | tr -d ' ')" = "$content_size" ] && [ "$(sha "$stage/lody")" = "$content_sha" ] || fail 'Executable failed SHA-256/size verification'
    chmod 755 "$stage/lody"
    status=0
    "$stage/lody" --version >/dev/null 2>"$tmp/lody.err" || status=$?
    if [ "$status" -ne 0 ]; then
      cat "$tmp/lody.err" >&2
      fail 'The downloaded Lody Rust daemon cannot run on this machine (Linux needs glibc 2.28 or newer).'
    fi
    # A running daemon keeps its old code and holds the storage lease that `daemon start` and
    # `pair --start` need, so the previous binary stops it first. `daemon stop` succeeds when
    # nothing runs; any other failure leaves the installed binary untouched. An offer implies start.
    if [ "$start" = true ] && [ -x "$rust_bin" ]; then
      echo 'Stopping the installed Lody Rust daemon so the new version takes over...'
      status=0
      "$rust_bin" daemon stop || status=$?
      [ "$status" -eq 0 ] || fail "Could not stop the Lody Rust daemon installed at $rust_bin (exit $status). Stop it, then run this installer again."
    fi
    mv -f "$stage/lody" "$rust_bin"
    echo "Installed the Lody Rust daemon $version at $rust_bin"
    if [ -n "$e2ee_offer" ]; then
      set -- pair --offer "$e2ee_offer" --start
    elif [ "$start" = true ]; then
      set -- daemon start
      [ -z "$auth" ] || set -- "$@" --auth "$auth"
    else
      set --
    fi
    if [ "$#" -gt 0 ]; then
      status=0
      run_lody "$rust_bin" "$@" || status=$?
      if [ "$status" -ne 0 ]; then
        echo "The Lody Rust daemon is installed at $rust_bin, but connecting it failed; see the message above." >&2
        exit "$status"
      fi
    fi
    if [ "$start" = true ]; then echo 'It does not start at boot. After a reboot, start it again with:'; else echo 'It does not start at boot. Start it with:'; fi
    echo "  $rust_bin daemon start"
    exit 0
  fi
  gzip -dc "$tmp/daemon.gz" > "$tmp/daemon"
  [ "$(wc -c < "$tmp/daemon" | tr -d ' ')" = "$content_size" ] && [ "$(sha "$tmp/daemon")" = "$content_sha" ] || fail 'Executable failed SHA-256/size verification'
  chmod 700 "$tmp/daemon"
  fetch "$release_base/node.gz" "$tmp/node.gz" 536870912
  # The verified capsule independently checks this Node archive against embedded
  # compressed and extracted identities before installing it in the digest cache.
  status=0
  "$tmp/daemon" __sea-install-node "$tmp/node.gz" 2>"$tmp/daemon.err" || status=$?
  if [ "$status" -ne 0 ]; then
    cat "$tmp/daemon.err" >&2
    [ "$os" != linux ] || diagnose_linux_runtime_error "$tmp/daemon.err"
    exit "$status"
  fi
  if [ -s "$tmp/daemon.err" ]; then
    cat "$tmp/daemon.err" >&2
  fi
  if [ "$uninstall" = true ]; then
    # shellcheck disable=SC2086 # fixed option words
    set -- uninstall $uninstall_flags
    run_lody "$tmp/daemon" "$@"
    exit $?
  fi
  if [ -n "$e2ee_offer" ]; then
    set -- daemon install --e2ee-offer "$e2ee_offer"
  elif [ "$start" = true ]; then
    set -- daemon install --start --autostart
    [ -z "$auth" ] || set -- "$@" --auth "$auth"
  else
    set -- daemon install
  fi
  [ "$replace" != true ] || set -- "$@" --replace
  [ "$no_modify_path" != true ] || set -- "$@" --no-modify-path
  run_lody "$tmp/daemon" "$@"
}
main "$@"
