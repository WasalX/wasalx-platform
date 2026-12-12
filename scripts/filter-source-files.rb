# frozen_string_literal: true

require 'yaml'

config = YAML.safe_load_file('.pre-commit-config.yaml', aliases: true)
hooks = config.fetch('repos').flat_map { |repo| repo.fetch('hooks') }
omit = Regexp.new(config.fetch('exclude'))
web = /\.(?:[cm]?[jt]sx?|css|ya?ml)\z/
dockerfile = Regexp.new(hooks.find { |hook| hook.fetch('id') == 'dockerfile-format' }.fetch('files'))
other = /\.(?:gypi?|py[itw]?|ipynb|tac|wsgi|rb|rake|gemspec|jbuilder|java|sql)\z/i
template = /\.ftl\z/
shell = /\.(?:ash|bash|bats|cbsd|csh|dash|ksh|mksh|sh|tcsh|zsh)\z/i
names = /\A(?:
  \.bash_(?:aliases|profile)|\.bashrc|\.envrc|\.pdbrc|\.profile|\.z(?:login|logout|profile|shrc|shenv)|
  Brewfile|config\.ru|direnvrc|Fastfile|Gemfile|PKGBUILD|Rakefile|Vagrantfile|wscript
)\z/x
shebang = /\A\#![^\n]*\b(?:
  ash|bash|bats|cbsd|csh|dash|ksh|mksh|sh|tcsh|zsh|python[23]?(?:\.\d+)*|ruby(?:\.\d+)*
)(?:\s|\z)/x

STDIN.each_line("\0").each_slice(2) do |status, entry|
  path = entry.delete_suffix("\0")
  next if omit.match?(path) || !File.file?(path) || File.symlink?(path)

  is_dockerfile = dockerfile.match?(path)
  next unless status == "A\0" || is_dockerfile || path.end_with?('.java', '.ftl')

  name = File.basename(path)
  if web.match?(name) || other.match?(name) || is_dockerfile || template.match?(name) ||
     shell.match?(name) || names.match?(name) ||
     (File.executable?(path) && shebang.match?(File.binread(path, 256)))
    print entry
  end
end
