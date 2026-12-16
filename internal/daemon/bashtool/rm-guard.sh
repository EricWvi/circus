# The daemon supplies a fixed home and an absolute interpreter. Never
# delegate a startup probe to a user-provided rm.
if [[ $# == 1 && $1 == -f ]]; then exit 0; fi
set +f
unset GLOBIGNORE
shopt -u dotglob
shopt -s nullglob
refuse() {
    printf '%s\n' "$1" >&2
    exit 1
}
counts() { [[ -L $1 || -d $1 || -s $1 ]]; }

entries=0 folders=0 hidden=0 slash=0 options=1
for arg in "$@"; do
    if (( options )); then
        case $arg in
            --) options=0; continue ;;
            -?*) continue ;;
        esac
    fi
    [[ -n $arg ]] || continue
    path=$arg
    while [[ $path != / && $path == */ ]]; do path=${path%/}; done
    base=${path##*/}
    if [[ $path == "$arg" && ( $base == . || $base == .. ) ]]; then continue; fi
    parent=${path%/*}
    if [[ $path != */* ]]; then parent=.; fi
    parent=${parent:-/}
    if [[ -d $arg ]]; then
        if [[ ! -L $arg ]]; then
            ancestor=$home
            while [[ -n $ancestor ]]; do
                if [[ $arg -ef $ancestor ]]; then refuse "$protected"; fi
                ancestor=${ancestor%/*}
            done
            if [[ $arg -ef / || $arg -ef /System/Volumes/Data || $arg -ef /System/Volumes ]]; then refuse "$protected"; fi
        fi
        # Merged-usr installations keep critical links directly under /.
        # For project links, only a trailing slash selects the target.
        if [[ $parent -ef / || ( $arg == */ && $arg/.. -ef / ) ]]; then
            for top in Applications Library System Users Volumes private bin boot dev etc home lib lib32 lib64 libx32 media mnt nix opt root run sbin snap srv sys tmp usr var; do
                if [[ $arg -ef /$top ]]; then refuse "$protected"; fi
            done
        fi
    fi
    [[ $parent -ef $home ]] && counts "$path" || continue
    case $base in
        -*) continue ;;
        .*) ((hidden++)); continue ;;
    esac
    ((entries++))
    if [[ ! -L $path && -d $path ]]; then
        ((folders++))
        if [[ $arg == */ ]]; then slash=1; fi
    fi
done
if (( hidden > 1 )); then
    for path in "$home"/.[!.]* "$home"/..?*; do
        if counts "$path"; then ((hidden--)); fi
    done
    if (( hidden >= 0 )); then refuse "$sweep"; fi
fi
if (( entries > 1 )); then
    total=0 dirs=0
    for path in "$home"/*; do
        [[ ${path##*/} != -* ]] && counts "$path" || continue
        ((total++))
        if [[ ! -L $path && -d $path ]]; then ((dirs++)); fi
    done
    if (( entries >= total || (slash && folders > 1 && folders >= dirs) )); then refuse "$sweep"; fi
fi

# Prefer a lexical lookup to avoid stat calls on unrelated network mounts.
# If invoked through a different spelling, compare file identities instead.
for mode in text inode; do
    rest=$PATH:
    before= after= seen= found=
    while [[ -n $rest ]]; do
        dir=${rest%%:*}
        rest=${rest#*:}
        candidate=${dir:-.}/rm
        if [[ $candidate == "$0" || ( $mode == inode && $candidate -ef $0 ) ]]; then
            before=$seen
            after=$rest
            found=1
        else
            seen=$seen$dir:
        fi
    done
    [[ $found ]] && break
done

# Try paths after the last shim first, then paths ahead of it.
search=${found:+$after$before}
[[ $found ]] || search=$PATH:
rest=$search
while [[ -n $rest ]]; do
    dir=${rest%%:*}
    rest=${rest#*:}
    candidate=${dir:-.}/rm
    if [[ -x $candidate && ! -d $candidate && ! $candidate -ef $0 ]]; then
        PATH=${search%:}
        exec -a rm "$candidate" "$@"
    fi
done
if [[ -x /bin/rm && ! /bin/rm -ef $0 ]]; then exec /bin/rm "$@"; fi
printf '%s\n' 'rm: command not found' >&2
exit 127
