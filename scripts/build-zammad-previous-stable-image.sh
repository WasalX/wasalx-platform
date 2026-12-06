#!/usr/bin/env bash
set -euo pipefail

readonly ZAMMAD_VERSION="7.0.3"
readonly ZAMMAD_REVISION="3c049340467b9e7b83a96facf427f2a8e119da54"
readonly ZAMMAD_DOCKERFILE_SHA256="4a97ca1711dbde582ff4b426e189c1973d8473ca33163462942cc949c2435612"
readonly ZAMMAD_ARCHIVE_SHA256="f249fba7fd17b3345d287b101b8442493f815404321781fa4afa51a0a0364788"
readonly WASALX_PACKAGE_VERSION="0.5.100"
readonly WASALX_PACKAGE_SHA256="94ba4a430a219c5869cb00eff184490b9b4a33bf3d58f31d1e369275f9ce163f"

# The rc.2 installer supports the package model shared by Zammad 7.0.3 and 7.1.3.
readonly WASALX_INSTALLER_COMMIT="0c01af34ff72cf925a044476056d5e0640569760"


workspace_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
image_tag="${WASALX_ZAMMAD_COMPAT_IMAGE:-wasalx/zammad:${ZAMMAD_VERSION}-wasalx-${WASALX_PACKAGE_VERSION}-compat}"
worktree_parent=$(mktemp -d "${TMPDIR:-/tmp}/wasalx-zammad-${ZAMMAD_VERSION}.XXXXXX")
worktree="${worktree_parent}/source"
artifact="${workspace_root}/build/zammad/wasalx-${WASALX_PACKAGE_VERSION}.zpm"

cleanup() {
  if [[ "${WASALX_KEEP_ZAMMAD_COMPAT_SOURCE:-0}" == "1" ]]; then
    printf 'kept compatibility source at %s\n' "${worktree}"
  else
    rm -rf "${worktree_parent}"
  fi
}
trap cleanup EXIT

for command in curl docker git gzip node shasum tar; do
  command -v "${command}" >/dev/null || {
    printf 'required command is unavailable: %s\n' "${command}" >&2
    exit 1
  }
done

legacy_installer=$(git -C "${workspace_root}" show "${WASALX_INSTALLER_COMMIT}:infra/docker/full/zammad/install-package.rb") || {
  printf 'the v0.1.0-rc.2 installer source is required in this checkout\n' >&2
  exit 1
}

(cd "${workspace_root}" && node scripts/build-zammad-package.mjs)
actual_package_sha=$(shasum -a 256 "${artifact}" | awk '{print $1}')
[[ "${actual_package_sha}" == "${WASALX_PACKAGE_SHA256}" ]] || {
  printf 'WasalX package digest mismatch: %s\n' "${actual_package_sha}" >&2
  exit 1
}

sh "${workspace_root}/infra/docker/fetch-source-archive.sh" zammad/zammad \
  "${ZAMMAD_REVISION}" "${ZAMMAD_ARCHIVE_SHA256}" "${worktree}"

actual_dockerfile_sha=$(shasum -a 256 "${worktree}/Dockerfile" | awk '{print $1}')
[[ "${actual_dockerfile_sha}" == "${ZAMMAD_DOCKERFILE_SHA256}" ]] || {
  printf 'upstream Dockerfile changed: expected %s, received %s\n' \
    "${ZAMMAD_DOCKERFILE_SHA256}" "${actual_dockerfile_sha}" >&2
  exit 1
}

node "${workspace_root}/infra/docker/full/zammad/unpack-zpm.mjs" \
  "${artifact}" "${worktree}" wasalx "${WASALX_PACKAGE_VERSION}"
install -d "${worktree}/contrib" "${worktree}/.wasalx-runtime"
install -m 0644 "${artifact}" "${worktree}/contrib/wasalx.zpm"
install -m 0755 "${workspace_root}/infra/docker/full/zammad/install-package.sh" \
  "${worktree}/.wasalx-runtime/install-package.sh"
printf '%s\n' "${legacy_installer}" > "${worktree}/.wasalx-runtime/install-package.rb"
install -m 0644 "${workspace_root}/infra/docker/full/zammad/verify-package.rb" \
  "${worktree}/.wasalx-runtime/verify-package.rb"
install -m 0755 "${workspace_root}/infra/docker/full/zammad/bootstrap-runtime.sh" \
  "${worktree}/.wasalx-runtime/bootstrap-runtime.sh"
install -m 0644 "${workspace_root}/infra/docker/full/zammad/bootstrap-runtime.rb" \
  "${worktree}/.wasalx-runtime/bootstrap-runtime.rb"

node "${workspace_root}/scripts/prepare-zammad-previous-stable-image.mjs" \
  "${worktree}" "${ZAMMAD_VERSION}" "${WASALX_PACKAGE_VERSION}" \
  "${WASALX_PACKAGE_SHA256}" "${ZAMMAD_REVISION}" \
  "$(git -C "${workspace_root}" rev-parse HEAD)" \
  "$(git -C "${workspace_root}" rev-parse 'HEAD^{tree}')"

docker build --progress=plain \
  --build-arg "COMMIT_SHA=${ZAMMAD_REVISION}" \
  --build-arg "WASALX_GIT_MIRROR_PREFIX=${WASALX_GIT_MIRROR_PREFIX:-}" \
  --tag "${image_tag}" \
  "${worktree}"

docker image inspect "${image_tag}" --format \
  'built {{.RepoTags}} id={{.Id}} user={{.Config.User}} version={{index .Config.Labels "org.opencontainers.image.version"}} revision={{index .Config.Labels "org.opencontainers.image.revision"}}'
