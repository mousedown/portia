#!/usr/bin/env bash
# Install Portia: the `portia` CLI on your PATH and the Portia skills in Claude Code.
#
#   curl -fsSL https://raw.githubusercontent.com/mousedown/portia/main/scripts/install.sh | bash
#
# or, from a checkout:  ./scripts/install.sh
#
# It installs a pinned Bun if you do not have it, checked against its SHA-256, and the latest release of Portia (main until the
# first release). Everything goes under your home directory; it never uses sudo.
#
# Options:
#   --ref <ref>  install this tag, branch or commit instead of the latest release. A full
#                commit hash pins the exact source: git checks the content against it.
#   --design     also install headless Chromium for design checks
#   --no-skills  install the CLI only, for the Claude Code plugin, which carries the skills
#   --uninstall  remove the CLI link and the skill links (keeps ~/.portia)
#
# Environment:
#   PORTIA_REF        the same as --ref
#   PORTIA_REPO_URL   where to clone from (default https://github.com/mousedown/portia.git)
#   PORTIA_SRC        where the source is cloned (default ~/.portia/src)
#   PORTIA_BIN_DIR    where the `portia` link goes (default $BUN_INSTALL/bin or ~/.bun/bin)
#   CLAUDE_SKILLS_DIR where the skill links go (default $CLAUDE_CONFIG_DIR/skills, else ~/.claude/skills)
set -euo pipefail

# Everything runs from main, called on the last line, so a download cut off part-way
# through `curl | bash` runs nothing at all.
main() {
	local repo_url="${PORTIA_REPO_URL:-https://github.com/mousedown/portia.git}"
	local home="${PORTIA_HOME:-$HOME/.portia}"
	local src="${PORTIA_SRC:-$home/src}"
	local bin_dir="${PORTIA_BIN_DIR:-${BUN_INSTALL:-$HOME/.bun}/bin}"
	# Claude Code reads skills from $CLAUDE_CONFIG_DIR when it is set, not ~/.claude.
	local skills_dir="${CLAUDE_SKILLS_DIR:-${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills}"
	local ref="${PORTIA_REF:-}" design=0 uninstall=0 skills=1

	while [ $# -gt 0 ]; do
		case "$1" in
		--ref)
			[ $# -ge 2 ] || die "--ref needs a tag, branch or commit."
			ref="$2"
			shift
			;;
		--design) design=1 ;;
		--no-skills) skills=0 ;;
		--uninstall) uninstall=1 ;;
		-h | --help)
			echo "Usage: install.sh [--ref <ref>] [--design] [--no-skills] [--uninstall]"
			return 0
			;;
		*) die "Unknown option: $1" ;;
		esac
		shift
	done

	if [ "$uninstall" = 1 ]; then
		remove_link "$bin_dir/portia"
		for skill in portia portia-setup; do
			remove_link "$skills_dir/$skill"
		done
		say "Uninstalled. Source, profiles and run state are left in $home."
		return 0
	fi

	case "$(uname -s)" in
	Darwin | Linux) ;;
	*) die "Portia runs on macOS and Linux. On Windows, install inside WSL." ;;
	esac

	# 1. What the install itself needs
	has git || die "git is required: https://git-scm.com/downloads"
	local shell_path="$PATH"
	ensure_bun

	# 2. Source: this checkout when run from one, otherwise clone or update
	local here="" script="${BASH_SOURCE[0]:-}" checkout=0
	[ -n "$script" ] && [ -f "$script" ] && here="$(cd "$(dirname "$script")" && pwd)"
	if [ -z "$ref" ] && [ -n "$here" ] && [ -f "$here/../plugin/skills/portia/SKILL.md" ] && [ -f "$here/../src/cli/main.ts" ]; then
		src="$(cd "$here/.." && pwd)"
		checkout=1
		say "Using the checkout at $src"
	else
		fetch_source "$repo_url" "$src" "$ref"
	fi

	# 3. Dependencies. A contributor's checkout keeps its dev tools; an install needs none,
	# and no dependency's install script runs.
	say "Installing dependencies"
	if [ "$checkout" = 1 ]; then
		(cd "$src" && bun install --frozen-lockfile >/dev/null)
	else
		(cd "$src" && bun install --frozen-lockfile --production --ignore-scripts >/dev/null)
	fi

	# 4. The CLI
	mkdir -p "$bin_dir"
	[ ! -e "$bin_dir/portia" ] || [ -L "$bin_dir/portia" ] ||
		die "$bin_dir/portia already exists and is not a link. Move it, then run this again."
	ln -sfn "$src/src/cli/main.ts" "$bin_dir/portia"
	say "Linked $bin_dir/portia"

	# 5. The skills, unless the Claude Code plugin carries them
	if [ "$skills" = 1 ]; then
		mkdir -p "$skills_dir"
		local dir skill
		for dir in "$src"/plugin/skills/*/; do
			skill="$(basename "$dir")"
			if [ -e "$skills_dir/$skill" ] && [ ! -L "$skills_dir/$skill" ]; then
				warn "$skills_dir/$skill already exists and is not a link; left it alone."
			else
				ln -sfn "$src/plugin/skills/$skill" "$skills_dir/$skill"
				say "Linked the $skill skill into $skills_dir"
			fi
		done
	else
		say "Skipped the skill links: the Claude Code plugin carries the skills"
	fi

	# 6. Somewhere for private profiles
	mkdir -p "$home/profiles"

	# 7. Optional: Chromium for design checks
	if [ "$design" = 1 ]; then
		say "Installing Chromium for design checks"
		(cd "$src" && bunx playwright install chromium)
	fi

	"$bin_dir/portia" version >/dev/null || die "The portia CLI did not start."

	echo
	say "Installed $("$bin_dir/portia" version)."
	report_next_steps "$bin_dir" "$shell_path"
}

ensure_bun() {
	local bun_home="${BUN_INSTALL:-$HOME/.bun}"
	has bun && return 0
	if [ ! -x "$bun_home/bin/bun" ]; then
		install_bun "$bun_home"
	fi
	export PATH="$bun_home/bin:$PATH"
	has bun || die "Bun was installed but did not start: see https://bun.sh"
}

# One Bun version, from its GitHub release, run only once its SHA-256 matches. The hashes are
# that release's SHASUMS256.txt. x64 takes the baseline build, which runs on every x64 CPU.
install_bun() {
	local bun_home="$1" version="1.2.17" target sum tmp
	case "$(uname -s)-$(uname -m)" in
	Darwin-arm64) target=darwin-aarch64 sum=9f55fd213f2f768d02eb5b9885aaa44b1e1307a680c18622b57095302a931af9 ;;
	Darwin-x86_64) target=darwin-x64-baseline sum=a54b6a1778a522d8f8cf57c18095aca7642b009cf81613e48805fd82954fb0c1 ;;
	Linux-aarch64 | Linux-arm64) target=linux-aarch64 sum=a0b996f48c977beb4e87b09a471ded7e63ee5c2fb4b72790c7ab4badbc147d6b ;;
	Linux-x86_64) target=linux-x64-baseline sum=6ea1861db6a6cd44d1c8b4bafb22006f4ae49f6a2d077623bf3f456ada026d67 ;;
	*) die "No pinned Bun for $(uname -s) $(uname -m). Install Bun from https://bun.sh, then run this again." ;;
	esac
	if [ -f /etc/alpine-release ]; then
		case "$target" in
		linux-aarch64) target=linux-aarch64-musl sum=e85feb78bbff552ff6dcde0d99a7618f20df4544efd6248d9e97939709bc9406 ;;
		*) target=linux-x64-musl-baseline sum=db1264273691208b536253241cb7528a393f30139c60129947f60b0fa085bbfa ;;
		esac
	fi
	has curl || die "Bun is required, and installing it needs curl: https://bun.sh"
	has unzip || die "Installing Bun needs unzip. Install it, then run this again."
	say "Installing Bun $version"
	tmp="$(mktemp -d)"
	curl -fsSL -o "$tmp/bun.zip" "https://github.com/oven-sh/bun/releases/download/bun-v$version/bun-$target.zip" ||
		die "Could not download Bun $version."
	[ "$(sha256 "$tmp/bun.zip")" = "$sum" ] ||
		die "The Bun download does not match its checksum, so it was not installed. Try again, or install Bun from https://bun.sh."
	unzip -q "$tmp/bun.zip" -d "$tmp" || die "Could not unpack Bun."
	mkdir -p "$bun_home/bin"
	mv "$tmp/bun-$target/bun" "$bun_home/bin/bun"
	chmod 755 "$bun_home/bin/bun"
	ln -sfn bun "$bun_home/bin/bunx"
	rm -rf "$tmp"
}

sha256() {
	if has shasum; then
		shasum -a 256 "$1" | cut -d ' ' -f 1
	elif has sha256sum; then
		sha256sum "$1" | cut -d ' ' -f 1
	else
		die "Checking the Bun download needs shasum or sha256sum."
	fi
}

fetch_source() {
	local url="$1" src="$2" ref="$3"
	if [ -d "$src/.git" ]; then
		say "Updating $src"
		git -C "$src" fetch --quiet --tags --force origin
	else
		say "Downloading Portia into $src"
		mkdir -p "$(dirname "$src")"
		git clone --quiet "$url" "$src"
	fi
	if [ -z "$ref" ]; then
		ref="$(git -C "$src" tag --list 'v[0-9]*' --sort=-version:refname | grep -v -- - | head -n 1 || true)"
		[ -n "$ref" ] || ref=main
	fi
	if git -C "$src" show-ref --verify --quiet "refs/remotes/origin/$ref"; then
		git -C "$src" checkout --quiet -B "$ref" "origin/$ref" ||
			die "Could not update $src to $ref. Commit or discard the changes there, then run this again."
	else
		git -C "$src" checkout --quiet --detach "$ref" ||
			die "Could not check out $ref in $src. Check the name, and commit or discard any changes there."
	fi
}

# The install is done; these are what a first run needs, each with the one command that fixes it.
report_next_steps() {
	local bin_dir="$1" shell_path="$2" missing=0
	# Your shell's PATH, not the one this script extended for itself.
	case ":$shell_path:" in
	*":$bin_dir:"*) ;;
	*)
		missing=1
		warn "$bin_dir is not on your PATH yet. Run this now, and add it to your shell profile if a new terminal does not have it:"
		warn "  export PATH=\"$bin_dir:\$PATH\""
		;;
	esac
	if ! has gh; then
		missing=1
		warn "Portia opens PRs with the GitHub CLI, which is not installed: https://cli.github.com"
	elif ! gh auth status >/dev/null 2>&1; then
		missing=1
		warn "The GitHub CLI is not logged in. Run: gh auth login"
	fi
	if ! has claude; then
		missing=1
		warn "Portia runs in Claude Code, which is not installed: https://docs.claude.com/claude-code"
	fi
	[ "$missing" = 0 ] || echo
	cat <<NEXT
Next, in your repository:

  portia init          (or /portia-setup in Claude Code)

Then run an epic in Claude Code:

  /portia <EPIC>

Update by running this again. Remove with --uninstall.
NEXT
}

remove_link() {
	if [ -L "$1" ]; then
		rm "$1"
		say "Removed $1"
	fi
}

say() {
	if [ -t 1 ]; then printf '\033[1m%s\033[0m\n' "$*"; else printf '%s\n' "$*"; fi
}
warn() {
	if [ -t 2 ]; then printf '\033[33m! %s\033[0m\n' "$*" >&2; else printf '! %s\n' "$*" >&2; fi
}
die() {
	if [ -t 2 ]; then printf '\033[31m✗ %s\033[0m\n' "$*" >&2; else printf 'x %s\n' "$*" >&2; fi
	exit 1
}
has() { command -v "$1" >/dev/null 2>&1; }

main "$@"
