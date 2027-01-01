{{/* Keep the target present even when the CronJob or its exporter disappears. */}}
{{- define "wasalx.backupExpectation" -}}
{{- if .Values.controlPlaneBackup.enabled -}}
- record: wasalx:control_backup:expected
  expr: vector(1)
  labels:
    namespace: {{ .Release.Namespace | quote }}
    cronjob: wasalx-control-backup
{{- end -}}
{{- end -}}
