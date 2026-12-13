# kubectl apply can return several objects or a List. Verify the resulting
# pod before applying and again after the rollout with the same constraints.
[.[] | if .kind == "List" then .items[] else . end |
  select(.kind == "Deployment" and .metadata.name == "teslacam-replay") |
  .spec.template.spec] |
length == 1 and (.[0] |
  [.containers[]? | select(.name == "teslacam-replay").image] == [$app] and
  [.initContainers[]? | select(.name == "gdrive-serve-lite" and .restartPolicy == "Always").image] == [$gateway]
)
