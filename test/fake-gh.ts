// The fake gh that test/work.test.ts and test/claim.test.ts put on PATH, and the gh calls they look for on #7.

/**
 * Records each call in $FAKE_DIR/gh-calls. Prints the PRs in $FAKE_DIR/prs/<--head branch> (default none);
 * the issue as the Claim Gate's nth read sees it from $FAKE_DIR/gate.<n>, else $FAKE_DIR/gate (default ready-for-agent,
 * unassigned), through its --jq; the issue's labels from $FAKE_DIR/issue (default agent:working) otherwise. Saves a comment
 * to $FAKE_DIR/comment. A ref is a folder under $FAKE_DIR/refs/: creating one that exists, or deleting one that doesn't,
 * fails with GitHub's 422. FAKE_GH_FAIL=1 fails every call like no network; a call that starts with FAKE_GH_FAIL_CMD (or
 * $FAKE_DIR/fail-cmd), e.g. "issue edit", fails; one that starts with $FAKE_DIR/fail-once fails once.
 * FAKE_GH_RENDEZVOUS=<dir> holds each ref create's answer until two runs have made theirs, so both passed the Claim Gate
 * before either claims, and neither drops its Claim before the other's create; it fails the create after 10 s alone.
 */
export const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_DIR/gh-calls"
printf 'call gh %s\\n' "$*" >> "$FAKE_DIR/trace"
fail() { echo "\${1:-fake gh failed}" >&2; exit 1; }
once=$(cat "$FAKE_DIR/fail-once" 2>/dev/null)
if [ -n "$once" ]; then case "$*" in "$once"*) rm "$FAKE_DIR/fail-once"; fail;; esac; fi
if [ -n "\${FAKE_GH_FAIL:-}" ]; then fail; fi
cmd=\${FAKE_GH_FAIL_CMD:-$(cat "$FAKE_DIR/fail-cmd" 2>/dev/null)}
if [ -n "$cmd" ]; then case "$*" in "$cmd"*) fail;; esac; fi
prev=; jq=; for a; do if [ "$prev" = --jq ]; then jq=$a; fi; prev=$a; done
case "$1 $2" in
  "issue view")
    if [ -n "$jq" ]; then
      n=$(( $(cat "$FAKE_DIR/gate.count" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$FAKE_DIR/gate.count"
      g=$FAKE_DIR/gate.$n; [ -f "$g" ] || g=$FAKE_DIR/gate
      { cat "$g" 2>/dev/null || echo '{"labels":[{"name":"ready-for-agent"}],"assignees":[]}'; } | jq -r "$jq"; exit
    fi
    cat "$FAKE_DIR/issue" 2>/dev/null || echo '{"labels":[{"name":"agent:working"}],"assignees":[{"login":"me"}]}'; exit 0;;
  "issue comment") cat > "$FAKE_DIR/comment"; exit 0;;
  "api -X")
    if [ "$3" = POST ]; then
      for a; do case "$a" in ref=*) ref=\${a#ref=};; esac; done
      mkdir -p "$FAKE_DIR/$(dirname "$ref")"
      mkdir "$FAKE_DIR/$ref" 2>/dev/null; made=$?
      if [ -n "\${FAKE_GH_RENDEZVOUS:-}" ]; then
        touch "$FAKE_GH_RENDEZVOUS/$$"; i=0
        while [ "$(ls "$FAKE_GH_RENDEZVOUS" | wc -l)" -lt 2 ]; do
          i=$((i + 1)); if [ "$i" -gt 200 ]; then fail "fake gh: no other run taking the Claim"; fi; sleep 0.05
        done
      fi
      [ "$made" = 0 ] || fail "gh: Reference already exists (HTTP 422)"
    else
      rmdir "$FAKE_DIR/\${4#*/git/}" 2>/dev/null || fail "gh: Reference does not exist (HTTP 422)"
    fi; exit 0;;
  "issue edit"|"label create") exit 0;;
esac
prev=; for a; do if [ "$prev" = --head ]; then head=$a; fi; prev=$a; done
cat "$FAKE_DIR/prs/$head" 2>/dev/null || echo "[]"
`;

/** The command a refused run names for clearing the Claim on #7 that a dead run left. */
export const CLEAR = "npm run work -- acme/widget-api 7 --clear-claim";

/** The gh call that drops the Claim on #7. */
export const DROP =
  "api -X DELETE repos/acme/widget-api/git/refs/claims/issue-7";

/** The claim edit on #7. */
export const CLAIM_EDIT =
  "issue edit 7 --repo acme/widget-api --add-assignee @me --add-label agent:working --remove-label ready-for-agent";

/** The Hand-back's edit of #7. */
export const HAND_BACK =
  "issue edit 7 --repo acme/widget-api --remove-assignee @me --remove-label agent:working --add-label ready-for-agent";
