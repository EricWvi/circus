unalias find 2>/dev/null || true
function find {
    if [[ " ${1+$*} " == *' -prune '* && " ${1+$*} " == *' -delete '* ]]; then
        echo "find: -prune does nothing with -delete, because -delete visits each folder's contents first. Nothing was deleted. Use -exec rm {} + in place of -delete." >&2
        return 2
    fi
    # Claude Code runs its embedded bfs here. Run the caller's find, as the
    # native fallback does; the default path serves only when PATH has none.
    if builtin type -P find >/dev/null 2>&1; then
        command find ${1+"$@"}
    else
        command -p find ${1+"$@"}
    fi
}
