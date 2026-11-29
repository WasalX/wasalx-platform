#!/usr/bin/env bash
set -euo pipefail

cd /opt/zammad
/opt/zammad/bin/rails runner /usr/local/lib/wasalx/install-package.rb
/opt/zammad/bin/rake zammad:package:migrate
# Zammad checks package migrations during Rails startup, before a rake task can run.
export RAILS_CHECK_PENDING_MIGRATIONS=true
/opt/zammad/bin/rake zammad:package:verify
/opt/zammad/bin/rails runner /usr/local/lib/wasalx/verify-package.rb
