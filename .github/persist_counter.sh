#!/usr/bin/env bash
set -e
files=()
for f in state/comment_counter.json state/reprocess_done.json state/commented_episodes.json; do
  [ -f "$f" ] && files+=("$f")
done
if [ ${#files[@]} -eq 0 ]; then exit 0; fi
git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git add "${files[@]}"
if ! git diff --cached --quiet; then
  git commit -m "chore: update runner state [skip ci]"
  ok=0
  for i in 1 2 3 4; do
    if git push origin HEAD:main; then ok=1; break; fi
    git pull --rebase origin main >/dev/null 2>&1 || true
    sleep $((i * 3))
  done
  [ "$ok" = "1" ] || echo "state push failed after 4 attempts" >&2
fi
