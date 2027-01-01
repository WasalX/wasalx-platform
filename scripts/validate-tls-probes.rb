# frozen_string_literal: true

require "net/http"
require "open3"
require "openssl"
require "socket"
require "timeout"
require "tmpdir"
require "yaml"

helm, exporter, checks = ARGV

def render(helm, values, valid: true)
  output, errors, status = Open3.capture3(
    helm, "template", "demo", "infra/helm/wasalx", "--namespace", "dev", "-f", "-", stdin_data: values.to_yaml
  )
  abort "TLS render failed: #{errors}" if valid && !status.success?
  abort "Invalid TLS configuration rendered: #{values}" if !valid && status.success?
  YAML.load_stream(output).compact if valid
end

def certificate
  key = OpenSSL::PKey::EC.generate("prime256v1")
  cert = OpenSSL::X509::Certificate.new
  cert.version = 2
  cert.serial = 1
  cert.subject = cert.issuer = OpenSSL::X509::Name.parse("/CN=loopback")
  cert.public_key = key
  cert.not_before = Time.now - 60
  cert.not_after = Time.now + 86_400
  cert.add_extension(OpenSSL::X509::ExtensionFactory.new.create_extension("subjectAltName", "IP:127.0.0.1"))
  cert.sign(key, OpenSSL::Digest.new("SHA256"))
  context = OpenSSL::SSL::SSLContext.new
  context.cert = cert
  context.key = key
  context
end

def with_exporter(binary, cert)
  Dir.mktmpdir do |dir|
    ca = File.join(dir, "ca.pem")
    File.write(ca, cert.to_pem)
    config = File.join(dir, "blackbox.yml")
    http = { "fail_if_not_ssl" => true, "follow_redirects" => false, "tls_config" => { "ca_file" => ca } }
    probe = { "prober" => "http", "timeout" => "8s", "http" => http }
    File.write(config, { "modules" => { "wasalx_tls" => probe } }.to_yaml)
    Open3.popen2e(binary, "--web.listen-address=127.0.0.1:0", "--config.file=#{config}") do |_, logs, child|
      begin
        Timeout.timeout(15) do
          line = logs.each_line.find { |message| message.include?("Listening on") }
          port = line && line[/address=127\.0\.0\.1:(\d+)/, 1]
          abort "Exporter did not bind loopback" unless port
          yield port.to_i
        end
      ensure
        Process.kill("TERM", child.pid) if child.alive?
      end
    end
  end
end

def scrape(spec, origin, listener, context, status, port)
  prober = spec.fetch("prober")
  abort "Invalid prober" unless prober == { "url" => "127.0.0.1:#{port}", "scheme" => "http", "path" => "/probe" }
  server = OpenSSL::SSL::SSLServer.new(listener, context)
  responder = Thread.new do
    socket = server.accept
    socket.gets("\r\n\r\n")
    socket.write("HTTP/1.1 #{status} Test\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    socket.close
  end
  params = URI.encode_www_form(target: origin, module: spec.fetch("module"))
  client = Net::HTTP.new("127.0.0.1", port, nil)
  client.max_retries = 0
  client.open_timeout = client.read_timeout = 10
  response = client.get("#{prober.fetch('path')}?#{params}")
  response.value
  responder.value
  filter = spec.fetch("metricRelabelings")
  abort "Expected one metric filter" unless filter.size == 1
  abort "Invalid metric filter" unless filter[0].values_at("action", "sourceLabels") == ["keep", ["__name__"]]
  regex = /\A(?:#{filter[0].fetch("regex")})\z/
  response.body.each_line.filter_map do |line|
    name, value = line.split
    [name, Float(value)] if regex.match?(name&.split("{")&.first)
  end.to_h
end

def selector(labels)
  "{" + labels.map { |key, value| "#{key}=#{value.inspect}" }.join(",") + "}"
end

def verify(helm, checks, context, port, listeners)
  origins = listeners.transform_values { |listener| "https://127.0.0.1:#{listener.addr[1]}" }
  tls = { "exporterHost" => "127.0.0.1", "exporterPort" => port, "targets" => origins }
  settings = { "prometheusRule" => { "enabled" => true }, "tlsProbes" => tls }
  docs = render(helm, { "observability" => settings })
  probes = docs.select { |doc| doc["kind"] == "Probe" }
  rules = docs.find { |doc| doc["kind"] == "PrometheusRule" }
  abort "Expected one Probe per ID" unless probes.size == origins.size
  inputs = []
  samples = []
  selectors = rules.fetch("metadata").values_at("namespace", "labels")
  probes.each do |probe|
    abort "Unexpected Probe API" unless probe.fetch("apiVersion") == "monitoring.coreos.com/v1"
    metadata = probe.fetch("metadata")
    abort "Probe selectors differ" unless metadata.values_at("namespace", "labels") == selectors
    spec = probe.fetch("spec")
    static = spec.dig("targets", "staticConfig")
    labels = static.fetch("labels")
    id = labels.fetch("wasalx_tls_target")
    origin = origins.fetch(id)
    abort "Unexpected scope or labels" unless labels == { "wasalx_tls_scope" => "dev/demo", "wasalx_tls_target" => id }
    abort "Unexpected origin" unless static.fetch("static") == [origin]
    instance = { "targetLabel" => "instance", "replacement" => id }
    abort "Unsafe instance" unless static.fetch("relabelingConfigs") == [instance]
    status = id == "edge" ? 204 : 503
    metrics = scrape(spec, origin, listeners.fetch(id), context, status, port)
    expiry = context.cert.not_after.to_i
    abort "Unexpected blackbox output: #{metrics}" unless metrics == {
      "probe_success" => status == 204 ? 1 : 0, "probe_ssl_earliest_cert_expiry" => expiry
    }
    puts "Loopback HTTPS #{status}: #{metrics}"
    scrape_labels = labels.merge(
      "instance" => id, "job" => spec.fetch("jobName"), "namespace" => metadata.fetch("namespace")
    )
    metrics.merge("up" => 1).each do |name, value|
      inputs << { "series" => name + selector(scrape_labels), "values" => "#{value}+0x2" }
    end
    next unless status == 204

    samples << { "labels" => "wasalx:tls:verified_expiry_seconds" + selector(labels), "value" => expiry }
  end
  # Evaluate actual retained samples against the rendered rules and generated expectations.
  test = { "interval" => "1m", "input_series" => inputs, "promql_expr_test" => [
    { "expr" => "wasalx:tls:verified_expiry_seconds", "eval_time" => "2m", "exp_samples" => samples },
    {
      "expr" => "count(wasalx:tls:expected)", "eval_time" => "2m",
      "exp_samples" => [{ "labels" => "{}", "value" => origins.size }]
    }
  ] }
  File.write(File.join(checks, "tls-rules.yaml"), rules.fetch("spec").to_yaml)
  File.write(File.join(checks, "tls.yaml"), { "rule_files" => ["tls-rules.yaml"], "tests" => [test] }.to_yaml)
end

rules_enabled = { "prometheusRule" => { "enabled" => true } }
docs = render(helm, { "observability" => rules_enabled })
abort "Unexpected default probes" if docs.any? { |doc| doc["kind"] == "Probe" }
groups = docs.find { |doc| doc["kind"] == "PrometheusRule" }.dig("spec", "groups")
rules = groups.flat_map { |group| group.fetch("rules") }
abort "Unexpected default expectations" if rules.any? { |rule| rule["record"] == "wasalx:tls:expected" }
tls = { "exporterHost" => "exporter.test", "targets" => { "edge" => "https://edge.test" } }
settings = rules_enabled.merge("tlsProbes" => tls)
render(helm, { "deploymentProfile" => "assisted-alpha", "observability" => settings }, valid: false)
render(helm, { "observability" => { "tlsProbes" => tls } }, valid: false)
render(helm, { "observability" => settings.merge("enabled" => false) }, valid: false)
invalid_ports = [0, 65_536]
[
  { "exporterHost" => "" }, { "exporterHost" => "http://bad.test" },
  *invalid_ports.map { |port| { "exporterPort" => port } },
  *invalid_ports.map { |port| { "targets" => { "edge" => "https://edge.test:#{port}" } } },
  { "module" => "a?b" }, { "targets" => { "bad/id" => "https://edge.test" } },
  { "targets" => 33.times.to_h { |n| ["id#{n}", "https://edge.test"] } },
  *%w[http://edge.test https://edge.test/path https://user@edge.test https://edge.test?q
      https://edge.test#frag].map { |url| { "targets" => { "edge" => url } } }
].each do |invalid|
  render(helm, { "observability" => settings.merge("tlsProbes" => tls.merge(invalid)) }, valid: false)
end

context = certificate
TCPServer.open("127.0.0.1", 0) do |edge|
  TCPServer.open("127.0.0.1", 0) do |failed|
    with_exporter(exporter, context.cert) do |port|
      verify(helm, checks, context, port, { "edge" => edge, "failed" => failed })
    end
  end
end
