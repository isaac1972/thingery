#!/bin/bash
# Workflow script-injection guard (THI-2220).
#
# GitHub Actions substitutes `${{ }}` expressions into `run:`/`script:`
# strings before the shell ever sees them: the expression result is spliced
# verbatim into the bash script text, so any context value that is not
# fully repo-controlled becomes shell code (command injection, CWE-78 —
# the class PR #470 eliminated from pipeline-watchdog.yml and this script's
# sibling fix removed from no-private-paths.yml). The sanctioned channel is
# a step-level `env:` entry: interpolated there, the value stays inert data
# the shell only expands quoted at use.
#
# This guard fails any workflow that puts `${{ }}` inside a `run:` or
# `script:` block, so the insecure pattern cannot re-enter. Line-based,
# block-scalar-aware, dependency-free (no YAML lib in the repo by design).
# Runs in milliseconds on every CI run.
#
# Known limitation (documented, accepted): a `defaults.run.shell:` mapping
# is scanned as script content — harmless in practice, that key takes no
# interpolation, and flagging it only ever costs a rename.
#
# Exits nonzero on any violation. Run from anywhere inside the repo:
#   bash scripts/check-workflow-interpolation.sh

set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

fail=0
ok()  { echo "ok: $*"; }
bad() { echo "FAIL: $*" >&2; fail=1; }

pattern='${{'

# scan_file FILE
# Prints "LINENO: line" for every `${{` found inside run:/script: content;
# empty output means clean.
scan_file() {
  local file="$1"
  local line indent content in_run=0 run_indent=0 lineno=0
  while IFS= read -r line || [[ -n "$line" ]]; do
    lineno=$((lineno + 1))
    line="${line%$'\r'}"

    if (( in_run )); then
      # Blank lines never terminate a YAML block scalar.
      [[ -z "${line//[[:space:]]/}" ]] && continue
      indent="${line%%[! ]*}"
      indent=${#indent}
      if (( indent > run_indent )); then
        # Inside a run:/script: block scalar — every more-indented line is
        # script text (GHA interpolates expressions in comments too, so
        # comment lines are scanned as well).
        [[ "$line" == *"$pattern"* ]] && echo "${lineno}: $line"
        continue
      fi
      in_run=0
    fi

    # Does this line open a run:/script: value? Steps are YAML list items,
    # so an optional "- " marker may precede the key. run_indent tracks the
    # KEY column (mapping level), not the dash column — a sibling mapping
    # key (e.g. env: placed after run:) sits at the key column and must end
    # the block rather than be scanned as script text.
    if [[ "$line" =~ ^([[:space:]]*)(-[[:space:]]+)?(run|script):(.*)$ ]]; then
      content="${BASH_REMATCH[4]}"
      content="${content#"${content%%[! ]*}"}" # trim leading spaces
      run_indent=$(( ${#BASH_REMATCH[1]} + ${#BASH_REMATCH[2]} ))
      # Inline scalar — including block-scalar indicator lines (|, >, with
      # optional chomping/indent modifiers), whose inline trailer would
      # still be script text. More-indented continuation lines are scanned
      # via the block branch above (valid-YAML folding means a more-
      # indented line here can only belong to this scalar).
      [[ -n "$content" && "$content" == *"$pattern"* ]] && echo "${lineno}: $content"
      in_run=1
    fi
  done < "$file"
}

# --- Self-test: the scanner must catch each shape of the pattern (regression
# test — fails if the scanner logic is broken), and must not flag sanctioned
# env-position usage.
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/bad-block.yml" <<'EOF'
jobs:
  j:
    steps:
      - run: |
          set -euo pipefail
          base="origin/${{ github.base_ref }}"
EOF
cat > "$tmp/good-env.yml" <<'EOF'
jobs:
  j:
    steps:
      - env:
          BASE_REF: ${{ github.base_ref }}
        run: |
          set -euo pipefail
          base="origin/$BASE_REF"
EOF
cat > "$tmp/bad-inline.yml" <<'EOF'
jobs:
  j:
    steps:
      - run: echo "msg ${{ github.event.head_commit.message }}"
EOF
cat > "$tmp/good-contexts.yml" <<'EOF'
jobs:
  j:
    if: github.ref == 'refs/heads/${{ vars.X }}'
    steps:
      - uses: actions/checkout@v4
        with:
          ref: ${{ inputs.branch }}
        env:
          NOTE: ${{ secrets.TOKEN }}
        run: echo "done"
EOF
cat > "$tmp/bad-script-composite.yml" <<'EOF'
runs:
  steps:
    - script: node ${{ inputs.target }}
EOF
# Sibling mapping key placed AFTER run: (env after run is valid GHA): its
# values interpolate expressions legitimately and must NOT be scanned.
cat > "$tmp/good-env-after-run.yml" <<'EOF'
jobs:
  j:
    steps:
      - run: |
          echo "deploying"
        env:
          TOKEN: ${{ secrets.TOKEN }}
      - name: next step
        run: echo done
EOF
# Blank lines inside a block scalar do not end it: a violation after one is
# still script text and must be caught.
cat > "$tmp/bad-blank-line.yml" <<'EOF'
jobs:
  j:
    steps:
      - run: |
          echo start

          curl "${{ vars.HOOK }}"
EOF

hits="$(scan_file "$tmp/bad-block.yml")" || true
if [[ -n "$hits" ]]; then ok "self-test: block-scalar run violation caught"; else bad "self-test: block-scalar run violation NOT caught"; fi

hits="$(scan_file "$tmp/good-env.yml")" || true
if [[ -z "$hits" ]]; then ok "self-test: env-position usage not flagged"; else bad "self-test: env-position usage false-positive: $hits"; fi

hits="$(scan_file "$tmp/bad-inline.yml")" || true
if [[ -n "$hits" ]]; then ok "self-test: inline run violation caught"; else bad "self-test: inline run violation NOT caught"; fi

hits="$(scan_file "$tmp/good-contexts.yml")" || true
if [[ -z "$hits" ]]; then ok "self-test: if:/with:/env: contexts not flagged"; else bad "self-test: if:/with:/env: false-positive: $hits"; fi

hits="$(scan_file "$tmp/bad-script-composite.yml")" || true
if [[ -n "$hits" ]]; then ok "self-test: composite script: violation caught"; else bad "self-test: composite script: violation NOT caught"; fi

hits="$(scan_file "$tmp/good-env-after-run.yml")" || true
if [[ -z "$hits" ]]; then ok "self-test: env-after-run sibling not flagged"; else bad "self-test: env-after-run false-positive: $hits"; fi

hits="$(scan_file "$tmp/bad-blank-line.yml")" || true
if [[ -n "$hits" ]]; then ok "self-test: post-blank-line violation caught"; else bad "self-test: post-blank-line violation NOT caught"; fi

# --- Real scan: all repo workflows must be clean.
shopt -s nullglob
workflows=(.github/workflows/*.yml .github/workflows/*.yaml)
if (( ${#workflows[@]} == 0 )); then
  bad "no workflow files found under .github/workflows"
fi
for wf in "${workflows[@]}"; do
  hits="$(scan_file "$wf")" || true
  if [[ -z "$hits" ]]; then
    ok "$wf clean"
  else
    bad "$wf has \${{ }} inside run:/script: content:"
    while IFS= read -r hit; do echo "  line ${hit%%: *} ${hit#*: }" >&2; done <<< "$hits"
  fi
done

if (( fail )); then
  echo "workflow-interpolation guard: FAIL" >&2
  echo "Move the interpolation to a step-level env: entry and expand it quoted in the script (see scripts/check-pipeline-watchdog.mjs callers / #470)." >&2
fi
exit $fail
