{{- $rules := .Values.observability.prometheusRule -}}
{{- $tls := .Values.observability.tlsProbes -}}
{{- range $id, $origin := $tls.targets }}
---
apiVersion: monitoring.coreos.com/v1
kind: Probe
metadata:
  name: wasalx-tls-{{ $id }}
  namespace: {{ $rules.namespace | quote }}
  labels:
    app.kubernetes.io/name: wasalx-observability
    app.kubernetes.io/part-of: wasalx
    {{- with $rules.labels }}
    {{- toYaml . | nindent 4 }}
    {{- end }}
spec:
  jobName: wasalx-tls
  interval: 1m
  scrapeTimeout: 10s
  module: {{ $tls.module | quote }}
  prober:
    url: {{ printf "%s:%d" $tls.exporterHost (int $tls.exporterPort) | quote }}
    scheme: http
    path: /probe
  targets:
    staticConfig:
      static: [{{ $origin | quote }}]
      labels:
        {{- include "wasalx.tlsLabels" (dict "root" $ "id" $id) | nindent 8 }}
      # The operator already copied the URL to __param_target and instance.
      relabelingConfigs:
        - targetLabel: instance
          replacement: {{ $id | quote }}
  metricRelabelings:
    - action: keep
      sourceLabels: [__name__]
      regex: probe_success|probe_ssl_earliest_cert_expiry
{{- end }}
