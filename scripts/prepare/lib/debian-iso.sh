# Sourced by debian13-legacy.sh. Debian publishes its netinst ISO under a versioned name in the
# "current" directory, which only holds the latest point release: the point release is never written
# here, it is read from the SHA512SUMS listing (download) or from the source directory (build).

# netinst_pattern MAJOR: extended regex of the netinst ISO of a Debian major release, and of no
# variant of it (debian-edu-*, debian-mac-*).
netinst_pattern() { printf '^debian-%s([.][0-9]+)+-amd64-netinst[.]iso$' "$1"; }

# netinst_from_sums SUMS_FILE MAJOR: print the name of the single netinst ISO listed in a
# SHA512SUMS file. Fails with a message when there is none or several.
netinst_from_sums() {
  local names
  names=$(awk -v re="$(netinst_pattern "$2")" '{ name = $2; sub(/^\*/, "", name); if (name ~ re) print name }' "$1" | sort -u)
  if [[ -z "$names" ]]; then
    echo "prepare.sh: $1 lists no debian-$2.x amd64 netinst ISO (is Debian $2 still the current release?)." >&2
    return 1
  fi
  if [[ "$names" == *$'\n'* ]]; then
    echo "prepare.sh: $1 lists several debian-$2.x amd64 netinst ISOs: ${names//$'\n'/, }" >&2
    return 1
  fi
  printf '%s\n' "$names"
}

# local_netinst DIR MAJOR: print the name of the netinst ISO of DIR, the newest by version when
# there are several (said on stderr). Status 1, without message, when there is none.
local_netinst() {
  local file name pattern names=()
  pattern=$(netinst_pattern "$2")
  for file in "$1"/debian-*-amd64-netinst.iso; do
    name=${file##*/}
    if [[ -s "$file" && "$name" =~ $pattern ]]; then names+=("$name"); fi
  done
  (( ${#names[@]} > 0 )) || return 1
  name=$(printf '%s\n' "${names[@]}" | sort -V | tail -n 1)
  if (( ${#names[@]} > 1 )); then echo "  Several netinst ISOs in $1: using the newest, $name" >&2; fi
  printf '%s\n' "$name"
}

# sums_lists SUMS_FILE NAME: succeeds when the SHA512SUMS file has an entry for NAME.
sums_lists() {
  awk -v wanted="$2" '{ name = $2; sub(/^\*/, "", name); if (name == wanted) found = 1 } END { exit !found }' "$1"
}
