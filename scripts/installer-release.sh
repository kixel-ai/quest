#!/usr/bin/env bash
# Print the installer as a release publishes it: the template with the
# publishing repository and tags filled in, so a fork's release installs the
# fork's binaries and refers to its release history.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repository=${1:?usage: installer-release.sh owner/name tag [last-intel-tag]}
tag=${2:?usage: installer-release.sh owner/name tag [last-intel-tag]}
last_intel_tag=${3:-}
if [[ ! $repository =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
    printf 'Invalid repository: %s\n' "$repository" >&2
    exit 1
fi
if [[ ! $tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+[0-9A-Za-z.+-]*$ ]]; then
    printf 'Invalid release tag: %s\n' "$tag" >&2
    exit 1
fi
if [[ -n $last_intel_tag && ! $last_intel_tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    printf 'Invalid Intel release tag: %s\n' "$last_intel_tag" >&2
    exit 1
fi
sed -e "s|@REPOSITORY@|$repository|" -e "s|@TAG@|$tag|" \
    -e "s|@LAST_INTEL_TAG@|$last_intel_tag|" "$script_dir/installer.sh"
