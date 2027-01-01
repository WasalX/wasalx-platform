{{- define "wasalx.tlsLabels" -}}
wasalx_tls_scope: {{ printf "%s/%s" .root.Release.Namespace .root.Release.Name | quote }}
wasalx_tls_target: {{ .id | quote }}
{{- end -}}

{{/* Use the rules resource, independent of Probe discovery and exporter availability. */}}
{{- define "wasalx.tlsExpectations" -}}
- name: wasalx-tls-expectations
  rules:
    {{- range $id, $_ := .Values.observability.tlsProbes.targets }}
    - record: wasalx:tls:expected
      expr: vector(1)
      labels:
        {{- include "wasalx.tlsLabels" (dict "root" $ "id" $id) | nindent 8 }}
    {{- end }}
{{- end -}}
