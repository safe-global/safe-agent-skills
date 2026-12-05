#!/bin/sh
# npm prepare: sets core.hooksPath to .githooks at the root of a git checkout, and does nothing
# elsewhere. It keeps a hooks path that is already set to another directory, and it names the
# hooks of the hooks directory that stop.
prefix=$(git rev-parse --show-prefix 2> /dev/null) || exit 0
[ -z "$prefix" ] || exit 0
# npm pack --json writes its JSON to the stdout that this script shares.
exec 1>&2
want=.githooks
origin=$(git config --show-origin --get core.hooksPath | cut -f1)
current=$(git config --get core.hooksPath)
if [ "$current" = "$want" ]; then
  echo "hooks: core.hooksPath is $want already ($origin)."
  exit 0
fi
if [ -n "$current" ]; then
  echo "hooks: core.hooksPath is $current ($origin); kept, so the hooks of $want do not run."
  echo "hooks: to use them, run: git config core.hooksPath $want"
  exit 0
fi
dir=$(git rev-parse --git-path hooks)
stopped=''
for hook in "$dir"/*; do
  case $hook in
    *.sample) ;;
    *) [ -f "$hook" ] && stopped="$stopped ${hook##*/}" ;;
  esac
done
if [ -n "$stopped" ]; then
  echo "hooks: WARNING these hooks in $dir stop running:$stopped"
fi
git config core.hooksPath "$want"
echo "hooks: set core.hooksPath to $want in $(git rev-parse --git-common-dir)/config, for every"
echo "hooks: worktree of this clone. To undo: git config --unset core.hooksPath"
