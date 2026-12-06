# frozen_string_literal: true

require "yaml"
require "shellwords"

directory = ARGV.fetch(0)

AZURE_WORKFLOWS = %w[
  production-build
  production-deploy
  production-rollback
].freeze
OCI_WORKFLOWS = %w[
  oci-capacity-acquire
  oci-infrastructure
  oci-live-betting-activate
  oci-live-betting-disable
  oci-live-data-rollout
  oci-migrate
  oci-migration-recovery
  ghcr-package-management
  oci-ghcr-cache-recovery
  oci-production-build
  oci-production-deploy
  oci-production-rollback
  oci-release
  oci-restore-held-runtime
].freeze
PACKAGE_WORKFLOWS = %w[
  common-package-publish
].freeze
REQUIRED_SET = (AZURE_WORKFLOWS + OCI_WORKFLOWS + PACKAGE_WORKFLOWS).sort.freeze
PROTECTED_ENVIRONMENTS = {
  "common-package-publish" => "common-package-release",
  "production-rollback" => "production-emergency",
  "oci-capacity-acquire" => "oci-capacity-acquire",
  "oci-infrastructure" => "oci-infrastructure",
  "oci-live-betting-activate" => "oci-production",
  "oci-live-betting-disable" => "oci-production",
  "oci-live-data-rollout" => "oci-migration",
  "oci-migrate" => "oci-migration",
  "oci-migration-recovery" => "azure-migration-recovery",
  "ghcr-package-management" => "oci-infrastructure",
  "oci-ghcr-cache-recovery" => "oci-production",
  "oci-production-build" => "oci-build",
  "oci-production-deploy" => "oci-production",
  "oci-production-rollback" => "oci-production",
  "oci-release" => "oci-production",
  "oci-restore-held-runtime" => "oci-migration"
}.freeze
ROLLBACK_ACTION_PINS = {
  "common-package-publish" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/setup-node" => "a0853c24544627f65ddf259abe73b1d18a591444",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f"
  },
  "production-rollback" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "azure/login" => "a641126d1b8aa4d1fa005f4f92df94a3a4c4c906",
    "azure/aks-set-context" => "60623acbdcbbdcf799ad50a1adf8703874339f8b"
  },
  "oci-production-rollback" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/download-artifact" => "37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "oracle-actions/configure-kubectl-oke" => "77a733d79446dabe7bf0e58eb56197d33ce4dc58"
  },
  "oci-live-data-rollout" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/setup-node" => "a0853c24544627f65ddf259abe73b1d18a591444",
    "actions/download-artifact" => "37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "oracle-actions/configure-kubectl-oke" => "77a733d79446dabe7bf0e58eb56197d33ce4dc58"
  },
  "oci-live-betting-activate" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/download-artifact" => "37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/setup-node" => "a0853c24544627f65ddf259abe73b1d18a591444",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "oracle-actions/configure-kubectl-oke" => "77a733d79446dabe7bf0e58eb56197d33ce4dc58"
  },
  "oci-live-betting-disable" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/download-artifact" => "37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "oracle-actions/configure-kubectl-oke" => "77a733d79446dabe7bf0e58eb56197d33ce4dc58"
  },
  "oci-release" => {
    "actions/checkout" => "fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
    "actions/download-artifact" => "37930b1c2abaa49bbe596cd826c3c89aef350131",
    "actions/setup-node" => "a0853c24544627f65ddf259abe73b1d18a591444",
    "actions/upload-artifact" => "b7c566a772e6b6bfb58ed0dc250532a479d7789f",
    "oracle-actions/configure-kubectl-oke" => "77a733d79446dabe7bf0e58eb56197d33ce4dc58"
  }
}.freeze
FULL_SHA = /\A[0-9a-f]{40}\z/
AZURE_SECRET_NAME = /\A(?:AZURE[A-Z0-9_]*|ARM[A-Z0-9_]*|ACR[A-Z0-9_]*|
  RESOURCE_GROUP|CLUSTER_NAME)\z/ix
AZURE_DOT_SECRET_REFERENCE = %r{
  \bsecrets\s*\.\s*(?:AZURE[A-Z0-9_]*|ARM[A-Z0-9_]*|ACR[A-Z0-9_]*|
    RESOURCE_GROUP|CLUSTER_NAME)\b
}ix

def fail_inventory(message)
  warn "production workflow inventory rejected: #{message}"
  exit 1
end

def workflow_triggers(document)
  triggers = document["on"] || document[true] || {}
  triggers.is_a?(Hash) ? triggers : {}
end

def workflow_dispatch_inputs(document)
  dispatch = workflow_triggers(document)["workflow_dispatch"]
  inputs = dispatch.is_a?(Hash) ? dispatch["inputs"] : nil
  inputs.is_a?(Hash) ? inputs : {}
end

def require_content(content, pattern, message)
  fail_inventory(message) unless content.match?(pattern)
end

def reject_content(content, pattern, message)
  fail_inventory(message) if content.match?(pattern)
end

def workflow_run_scripts(document)
  jobs = document["jobs"]
  return [] unless jobs.is_a?(Hash)

  jobs.values.flat_map do |job|
    next [] unless job.is_a?(Hash) && job["steps"].is_a?(Array)

    job["steps"].map do |step|
      step["run"] if step.is_a?(Hash) && step["run"].is_a?(String)
    end.compact
  end
end

def workflow_scalar_values(value)
  case value
  when Hash
    value.values.flat_map { |child| workflow_scalar_values(child) }
  when Array
    value.flat_map { |child| workflow_scalar_values(child) }
  when String
    [value]
  else
    []
  end
end

def shell_logical_commands(script)
  commands = []
  current = []

  script.each_line do |raw_line|
    line = raw_line.rstrip
    stripped = line.strip
    next if stripped.empty? || stripped.start_with?("#")

    continued = line.match?(/\\\s*\z/)
    current << line.sub(/\\\s*\z/, "").strip
    next if continued

    commands << current.join(" ").gsub(/\s+/, " ").strip
    current = []
  end

  commands << current.join(" ").gsub(/\s+/, " ").strip unless current.empty?
  commands
end

def canonical_npm_mutation_subcommand(token)
  normalized = token.downcase
  if normalized.length >= 2 && "publish".start_with?(normalized)
    "publish"
  elsif normalized.length >= 3 && "unpublish".start_with?(normalized)
    "unpublish"
  elsif %w[dist-tag dist-tags].include?(normalized)
    "dist-tag"
  end
end

def npm_package_mutation_invocations(document)
  workflow_run_scripts(document).flat_map do |script|
    shell_logical_commands(script).flat_map do |command|
      tokens =
        begin
          Shellwords.shellsplit(command)
        rescue ArgumentError
          next command.match?(
            /\bnpm\b.*\b(?:pu(?:b(?:l(?:i(?:s(?:h)?)?)?)?)?|unp(?:u(?:b(?:l(?:i(?:s(?:h)?)?)?)?)?)?|dist-tags?)\b/i
          ) ?
            [["<unparseable-npm-mutation>"]] : []
        end

      tokens.each_index.map do |index|
        executable = tokens[index]
        next unless File.basename(executable).match?(/\Anpm(?:\.cmd)?\z/i)

        invocation = tokens[index..].map do |token|
          token.sub(/\A[;&|]+/, "").sub(/[;&|]+\z/, "")
        end.reject(&:empty?)
        canonical_invocation = invocation.dup
        mutation_index = nil
        mutation_subcommand = nil
        invocation.drop(1).each_with_index do |token, offset|
          canonical = canonical_npm_mutation_subcommand(token)
          next unless canonical

          mutation_index = offset + 1
          mutation_subcommand = canonical
          break
        end
        next unless mutation_index

        mutates_package =
          %w[publish unpublish].include?(mutation_subcommand) ||
          (
            mutation_subcommand == "dist-tag" &&
            invocation.drop(mutation_index + 1).any? do |token|
              %w[add rm].include?(token.downcase)
            end
          )
        if mutates_package
          canonical_invocation[mutation_index] = mutation_subcommand
          canonical_invocation
        end
      end.compact
    end
  end
end

def validate_dispatch_only_workflow!(name, document)
  triggers = workflow_triggers(document)
  fail_inventory("#{name} must be workflow_dispatch-only") unless triggers.keys == ["workflow_dispatch"]
end

def validate_required_workflow_dispatch_inputs!(name, document, expected_inputs)
  inputs = workflow_dispatch_inputs(document)
  unless inputs.keys.sort == expected_inputs.sort
    fail_inventory(
      "#{name} must expose exactly these workflow_dispatch inputs: #{expected_inputs.join(",")}"
    )
  end

  expected_inputs.each do |input_name|
    config = inputs[input_name]
    unless config.is_a?(Hash) && config["required"] == true
      fail_inventory("#{name} must require the #{input_name} dispatch input")
    end
  end
end

def validate_exact_permissions!(name, document, expected_permissions)
  permissions = document["permissions"]
  unless permissions.is_a?(Hash) && permissions == expected_permissions
    fail_inventory(
      "#{name} must set exact permissions " \
      "#{expected_permissions.map { |key, value| "#{key}=#{value}" }.join(",")}"
    )
  end
end

def uses_entries(content)
  entries = []
  content.each_line.with_index(1) do |line, line_number|
    match = line.match(/^\s*uses:\s*([^\s#]+)/)
    next unless match

    entries << [line_number, match[1]]
  end
  entries
end

def validate_expected_action_pins!(name, content)
  expected = ROLLBACK_ACTION_PINS.fetch(name)
  seen = {}

  uses_entries(content).each do |line_number, use|
    match = /\A(?<repository>[^@\s]+)@(?<ref>[^\s]+)\z/.match(use)
    unless match
      fail_inventory("#{name} line #{line_number} must pin actions to a reviewed full SHA")
    end

    repository = match[:repository]
    ref = match[:ref]
    expected_ref = expected[repository]
    unless expected_ref
      fail_inventory("#{name} line #{line_number} references an unexpected action #{repository}")
    end
    unless FULL_SHA.match?(ref)
      fail_inventory(
        "#{name} line #{line_number} must pin #{repository} to a full 40-character lowercase hex commit SHA"
      )
    end
    unless ref == expected_ref
      fail_inventory(
        "#{name} line #{line_number} must pin #{repository} to #{expected_ref}"
      )
    end

    seen[repository] = true
  end

  missing = expected.keys.reject { |repository| seen[repository] }
  return if missing.empty?

  fail_inventory("#{name} is missing reviewed pinned actions: #{missing.join(",")}")
end

def validate_environment!(name, document)
  jobs = document["jobs"]
  fail_inventory("#{name} must define jobs") unless jobs.is_a?(Hash) && !jobs.empty?
  expected_environment = PROTECTED_ENVIRONMENTS.fetch(name)

  jobs.each do |job_name, job|
    if job.is_a?(Hash) && job.key?("uses")
      fail_inventory(
        "#{name} job #{job_name} must not call a reusable workflow"
      )
    end
    environment = job.is_a?(Hash) ? job["environment"] : nil
    environment_name =
      environment.is_a?(Hash) ? environment["name"] : environment
    next if environment_name == expected_environment

    fail_inventory(
      "#{name} job #{job_name} must use reviewer-gated #{expected_environment}"
    )
  end
end

def validate_non_migration_secrets!(name, content)
  reject_content(
    content,
    AZURE_DOT_SECRET_REFERENCE,
    "#{name} must not receive Azure credentials"
  )

  content.scan(/\bsecrets\s*\[([^\]]+)\]/i).each do |match|
    expression = match.fetch(0).strip
    literal = /\A(['"])([A-Z0-9_]+)\1\z/i.match(expression)
    unless literal
      fail_inventory("#{name} must not use dynamic secret contexts")
    end
    if AZURE_SECRET_NAME.match?(literal[2])
      fail_inventory("#{name} must not receive Azure credentials")
    end
  end
end

def validate_common_package_publish_workflow!(file, document, content)
  name = "common-package-publish"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[source_sha confirmation]
  )
  validate_exact_permissions!(
    name,
    document,
    { "contents" => "read", "id-token" => "write" }
  )
  validate_environment!(name, document)
  validate_expected_action_pins!(name, content)

  jobs = document["jobs"]
  unless jobs.is_a?(Hash) && jobs.keys == ["publish"]
    fail_inventory("#{name} must use one protected publish job")
  end
  concurrency = document["concurrency"]
  unless concurrency == {
      "group" => "common-package-publish",
      "cancel-in-progress" => false
    }
    fail_inventory("#{name} must serialize publication without cancellation")
  end

  require_content(
    content,
    %r{run-name:\s*common-package publish\s+\$\{\{\s*inputs\.source_sha\s*\}\}},
    "#{name} run name must identify the exact source SHA"
  )
  require_content(
    content,
    /github\.run_attempt\s*==\s*1/,
    "#{name} must reject rerun attempts"
  )
  require_content(
    content,
    /github\.repository\s*==\s*['"]vasilyevstan\/betstan['"]/,
    "#{name} must bind publication to the canonical repository"
  )
  require_content(
    content,
    /\[\s*"\$GITHUB_REF_NAME"\s*=\s*"master"\s*\]/,
    "#{name} must reject non-master dispatches"
  )
  require_content(
    content,
    /\[\[\s*"\$SOURCE_SHA"\s*=~\s*\^\[0-9a-f\]\{40\}\$\s*\]\]/,
    "#{name} must require a complete lowercase source SHA"
  )
  require_content(
    content,
    %r{ref:\s*\$\{\{\s*inputs\.source_sha\s*\}\}},
    "#{name} must check out inputs.source_sha"
  )
  require_content(
    content,
    /git fetch --no-tags origin master:refs\/remotes\/origin\/master/,
    "#{name} must resolve the exact current master"
  )
  require_content(
    content,
    /\[\s*"\$SOURCE_SHA"\s*=\s*"\$\(git rev-parse origin\/master\)"\s*\]/,
    "#{name} must bind source_sha to current master"
  )
  require_content(
    content,
    /\[\s*"\$CONFIRMATION"\s*=\s*"PUBLISH COMMON PACKAGE EXACT SHA"\s*\]/,
    "#{name} must require the exact publication confirmation"
  )

  secret_names = content
    .scan(/\bsecrets\s*\.\s*([A-Z0-9_]+)/i)
    .flatten
    .map(&:upcase)
    .uniq
  unless secret_names == ["NPM_TOKEN"]
    fail_inventory("#{name} must receive only the NPM_TOKEN secret")
  end
  reject_content(
    content,
    /\bsecrets\s*\[/,
    "#{name} must not use dynamic secret contexts"
  )
  reject_content(
    content,
    /\b(?:npm\s+(?:unp(?:u(?:b(?:l(?:i(?:s(?:h)?)?)?)?)?)?|dist-tags?\s+(?:add|rm)|install))\b/,
    "#{name} must not mutate package history or re-resolve dependencies"
  )

  require_content(
    content,
    /\bnpm whoami\b/,
    "#{name} must authenticate before relying on registry state"
  )
  require_content(
    content,
    /npm view "\$package_name@\$package_version" version --json/,
    "#{name} must reject an already-published immutable version"
  )
  build_index = content.index("- name: Build, test, and pack one candidate")
  consumer_index = content.index("- name: Validate exact candidate in every backend")
  revalidation_index = content.index(
    "- name: Revalidate and publish the reviewed tarball under next"
  )
  publish_index = content.index('npm publish "$TARBALL"')
  unless build_index && consumer_index && revalidation_index && publish_index &&
      build_index < consumer_index &&
      consumer_index < revalidation_index &&
      revalidation_index < publish_index
    fail_inventory(
      "#{name} must test Common and every consumer before final publication revalidation"
    )
  end
  build_section = content[build_index...consumer_index]
  require_content(
    build_section,
    /^\s*npm ci\s*$/,
    "#{name} must install the Common lockfile exactly"
  )
  require_content(
    build_section,
    /^\s*npm run test:ci\s*$/,
    "#{name} must run the Common compatibility suite"
  )
  unless content.scan(/\bnpm pack --json\b/).length == 1
    fail_inventory("#{name} must create exactly one lifecycle-enabled tarball")
  end
  require_content(
    content,
    /npm publish "\$TARBALL"/,
    "#{name} must publish the reviewed tarball path"
  )
  %w[--tag\ next --access\ public --provenance --ignore-scripts].each do |flag|
    require_content(
      content,
      /#{Regexp.escape(flag)}/,
      "#{name} must publish with #{flag.tr("\\", "")}"
    )
  end
  mutation_invocations = npm_package_mutation_invocations(document)
  expected_publish_invocation = %w[
    npm publish $TARBALL --tag next --access public --provenance --ignore-scripts
  ]
  unless mutation_invocations == [expected_publish_invocation]
    fail_inventory(
      "#{name} must execute exactly one reviewed npm publish command with bound flags"
    )
  end
  require_content(
    content,
    /CANDIDATE_SHA256/,
    "#{name} must bind the candidate SHA-256"
  )
  revalidation_section = content[revalidation_index...publish_index]
  unless revalidation_section.match?(
      /\[\s*"\$GITHUB_SHA"\s*=\s*"\$SOURCE_SHA"\s*\]/
    ) &&
      revalidation_section.match?(
        /git fetch --no-tags origin master:refs\/remotes\/origin\/master/
      ) &&
      revalidation_section.match?(
        /\[\s*"\$SOURCE_SHA"\s*=\s*"\$\(git rev-parse origin\/master\)"\s*\]/
      ) &&
      revalidation_section.match?(
        /sha256sum "\$TARBALL".*"\$CANDIDATE_SHA256"/m
      )
    fail_inventory(
      "#{name} must refetch master and recheck the exact tarball immediately before publication"
    )
  end
  require_content(
    content,
    /unset REVIEWED_TARBALL/,
    "#{name} must isolate the reviewed tarball from consumer processes"
  )
  require_content(
    content,
    /tar -xzf "\$consumer_tarball"/,
    "#{name} consumers must use only the disposable tarball copy"
  )
  require_content(
    content,
    /cmp --silent "\$CANDIDATE_TARBALL" "\$registry_tarball"/,
    "#{name} must compare registry bytes with the reviewed tarball"
  )
  require_content(
    content,
    /dist-tags\.next/,
    "#{name} must verify the next dist-tag"
  )
  require_content(
    content,
    /\[\s*"\$next_version"\s*=\s*"\$PACKAGE_VERSION"\s*\]/,
    "#{name} must prove the next dist-tag names the published version"
  )
  require_content(
    content,
    /\[\s*"\$latest_after"\s*=\s*"\$LATEST_BEFORE"\s*\]/,
    "#{name} must prove the latest dist-tag is unchanged"
  )
  require_content(
    content,
    /dist\?\.attestations/,
    "#{name} must verify registry provenance metadata"
  )

  consumer_section = content[consumer_index...revalidation_index]
  services_match = consumer_section.match(/services=\(\s*([a-z0-9\s-]+?)\s*\)/m)
  expected_services = %w[
    auth
    backoffice
    bet
    event
    gamemaster
    moderation
    resulting
    slip
  ]
  unless services_match &&
      services_match[1].split == expected_services
    fail_inventory(
      "#{name} must validate the candidate against every current backend"
    )
  end
  require_content(
    consumer_section,
    %r{if \[ -f telemetry/package\.json \] &&\s+node -e 'process\.exit\(require\("\./telemetry/package\.json"\)\.dependencies\?\.\["@betstan/common"\] \? 0 : 1\)'; then\s+services\+=\(telemetry\)}m,
    "#{name} must include Telemetry only when it is a Common consumer"
  )
  require_content(
    consumer_section,
    %r{node_modules/@betstan/common},
    "#{name} must replace only the ignored installed Common package"
  )
  require_content(
    consumer_section,
    /Common consumer inventory mismatch/,
    "#{name} must reject an incomplete Common consumer inventory"
  )
  require_content(
    consumer_section,
    /readdirSync\("\.", \{ withFileTypes: true \}\)/,
    "#{name} must discover every top-level Common consumer"
  )
  require_content(
    consumer_section,
    %r{\./node_modules/\.bin/tsc --noEmit},
    "#{name} must typecheck every backend against the candidate"
  )
  require_content(
    consumer_section,
    /npm run test:ci -- --runInBand/,
    "#{name} must run every backend suite against the candidate"
  )
  require_content(
    content,
    /actions\/upload-artifact@/,
    "#{name} must retain immutable publication evidence"
  )
  require_content(
    content,
    /continue-on-error:\s*true/,
    "#{name} must continue to sanitized evidence capture after publication"
  )
  require_content(
    content,
    /if:\s*always\(\) && steps\.candidate\.outcome == 'success' && steps\.publish\.outcome != 'skipped'/,
    "#{name} must inspect every attempted publication outcome"
  )
  require_content(
    content,
    /trap record_verification EXIT/,
    "#{name} must record post-publication verification failures"
  )
  require_content(
    content,
    /if:\s*always\(\) && steps\.candidate\.outcome == 'success'\s*\n\s*uses:\s*actions\/upload-artifact@/,
    "#{name} must upload safely available evidence after verification failure"
  )
  require_content(
    content,
    /if:\s*always\(\) && steps\.registry\.outcome == 'failure'/,
    "#{name} must fail after retaining incomplete registry evidence"
  )
end

def validate_azure_rollback_workflow!(file, document, content)
  name = "production-rollback"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      target_sha
      baseline_source_run_id
      baseline_source_run_attempt
      baseline_artifact_name
      confirmation
    ]
  )
  validate_exact_permissions!(name, document, { "actions" => "read", "contents" => "read" })
  validate_environment!(name, document)
  validate_expected_action_pins!(name, content)

  require_content(
    content,
    %r{run-name:\s*rollback\s+\$\{\{\s*inputs\.target_sha\s*\}\}},
    "#{name} run name must identify the rollback target SHA"
  )
  require_content(
    content,
    /github\.run_attempt\s*==\s*1/,
    "#{name} must reject rerun attempts"
  )
  require_content(
    content,
    /\[\s*"\$GITHUB_REF_NAME"\s*=\s*"master"\s*\]/,
    "#{name} must reject non-master dispatches"
  )
  require_content(
    content,
    /CONFIRMATION:\s*\$\{\{\s*inputs\.confirmation\s*\}\}/,
    "#{name} must bind the production rollback confirmation through the environment"
  )
  require_content(
    content,
    /\[\s*"\$CONFIRMATION"\s*=\s*"ROLLBACK PRODUCTION EXACT DIGEST"\s*\]/,
    "#{name} must require the exact production rollback confirmation phrase"
  )
  reject_content(
    content,
    /\[\s*"\$\{\{\s*inputs\.confirmation\s*\}\}"/,
    "#{name} must not interpolate the rollback confirmation in shell code"
  )
  require_content(
    content,
    /\[\[\s*"\$TARGET_SHA"\s*=~\s*\^\[0-9a-f\]\{40\}\$\s*\]\]/,
    "#{name} must validate a complete lowercase target SHA"
  )
  require_content(
    content,
    /\[\[\s*"\$BASELINE_SOURCE_RUN_ID"\s*=~\s*\^\[1-9\]\[0-9\]\*\$\s*\]\]/,
    "#{name} must validate a numeric baseline source run ID"
  )
  require_content(
    content,
    /\[\s*"\$BASELINE_SOURCE_RUN_ATTEMPT"\s*=\s*"1"\s*\]/,
    "#{name} must bind rollback provenance to the first deploy attempt"
  )
  require_content(
    content,
    /\[\s*"\$BASELINE_ARTIFACT_NAME"\s*=\s*"production-baseline-\$\{BASELINE_SOURCE_RUN_ID\}-\$\{BASELINE_SOURCE_RUN_ATTEMPT\}"\s*\]/,
    "#{name} must bind rollback provenance to the exact baseline artifact"
  )
  require_content(
    content,
    /\[\s*"\$GITHUB_RUN_ATTEMPT"\s*=\s*"1"\s*\]/,
    "#{name} must reject rerun attempts inside the validation step"
  )
  require_content(
    content,
    %r{git fetch --quiet origin master:refs/remotes/origin/master},
    "#{name} must resolve current master before rollback"
  )
  require_content(
    content,
    /\[\s*"\$TARGET_SHA"\s*!=\s*"\$current_master"\s*\]/,
    "#{name} must reject rollbacks to the current master commit"
  )
  require_content(
    content,
    /git merge-base --is-ancestor "\$TARGET_SHA" "\$current_master"/,
    "#{name} must require the rollback target to remain on master history"
  )
  require_content(
    content,
    /shared-mongo-operation-lock-stan\.sh acquire/,
    "#{name} must acquire the reviewed rollback operation lock"
  )
  require_content(
    content,
    /shared-mongo-operation-lock-stan\.sh release/,
    "#{name} must always release the reviewed rollback operation lock"
  )
  require_content(
    content,
    /rollback-application-stan\.sh/,
    "#{name} must call the reviewed rollback executor"
  )
  require_content(
    content,
    /production-rollback-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/,
    "#{name} must upload attempt-bound rollback diagnostics"
  )
end

def validate_oci_rollback_workflow!(file, document, content)
  name = "oci-production-rollback"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      target_sha
      baseline_source_run_id
      baseline_source_run_attempt
      baseline_artifact_name
      infrastructure_run_id
      partial_rollback_run_id
      pre_recovery_build_run_id
      fenced_deploy_run_id
      fenced_data_run_id
      deployed_source_sha
      allow_legacy_admin_auth
      legacy_admin_auth_reason
      confirmation
    ]
  )
  validate_exact_permissions!(name, document, { "actions" => "read", "contents" => "read" })
  validate_environment!(name, document)
  validate_expected_action_pins!(name, content)

  require_content(
    content,
    %r{run-name:\s*oci-rollback\s+\$\{\{\s*inputs\.target_sha\s*\}\}},
    "#{name} run name must identify the rollback target SHA"
  )
  require_content(
    content,
    /group:\s*oci-control-plane/,
    "#{name} must use the shared reviewed OCI control-plane concurrency group"
  )
  require_content(
    content,
    /cancel-in-progress:\s*false/,
    "#{name} must keep reviewed rollback concurrency non-cancelling"
  )
  require_content(
    content,
    /github\.run_attempt\s*==\s*1/,
    "#{name} must reject rerun attempts"
  )
  require_content(
    content,
    /\[\s*"\$GITHUB_REF_NAME"\s*=\s*"master"\s*\]/,
    "#{name} must reject non-master dispatches"
  )
  require_content(
    content,
    /\[\s*"\$CONFIRMATION"\s*=\s*"ROLLBACK OCI EXACT DIGEST"\s*\]/,
    "#{name} must require the exact OCI rollback confirmation phrase"
  )
  require_content(
    content,
    /\[\[\s*"\$TARGET_SHA"\s*=~\s*\^\[0-9a-f\]\{40\}\$\s*\]\]/,
    "#{name} must validate a complete lowercase target SHA"
  )
  require_content(
    content,
    /\[\[\s*"\$BASELINE_SOURCE_RUN_ID"\s*=~\s*\^\[1-9\]\[0-9\]\*\$\s*\]\]/,
    "#{name} must validate a numeric baseline source run ID"
  )
  require_content(
    content,
    /\[\s*"\$BASELINE_SOURCE_RUN_ATTEMPT"\s*=\s*"1"\s*\]/,
    "#{name} must bind rollback provenance to the first deploy attempt"
  )
  require_content(
    content,
    /\[\s*"\$BASELINE_ARTIFACT_NAME"\s*=\s*"oci-production-baseline-\$\{BASELINE_SOURCE_RUN_ID\}-\$\{BASELINE_SOURCE_RUN_ATTEMPT\}"\s*\]/,
    "#{name} must bind rollback provenance to the exact baseline artifact"
  )
  require_content(
    content,
    /\[\[\s*"\$INFRASTRUCTURE_RUN_ID"\s*=~\s*\^\[1-9\]\[0-9\]\*\$\s*\]\]/,
    "#{name} must validate a numeric infrastructure run ID"
  )
  require_content(
    content,
    /\[\[\s*"\$PARTIAL_ROLLBACK_RUN_ID"\s*=~\s*\^\(0\|\[1-9\]\[0-9\]\*\)\$\s*\]\]/,
    "#{name} must validate an optional partial rollback run ID"
  )
  require_content(
    content,
    /\[\[\s*"\$PRE_RECOVERY_BUILD_RUN_ID"\s*=~\s*\^\(0\|\[1-9\]\[0-9\]\*\)\$\s*\]\]/,
    "#{name} must validate the optional pre-recovery build run ID"
  )
  require_content(
    content,
    /\[\s*"\$CONFIRMATION"\s*=\s*"RECOVER OCI PARTIAL ROLLBACK"\s*\]/,
    "#{name} must require the exact partial rollback recovery confirmation phrase"
  )
  require_content(
    content,
    %r{actions/runs/\$PARTIAL_ROLLBACK_RUN_ID/attempts/1},
    "#{name} must inspect the immutable failed rollback attempt"
  )
  require_content(
    content,
    %r{actions/runs/\$PRE_RECOVERY_BUILD_RUN_ID/attempts/1},
    "#{name} must inspect the immutable pre-recovery build attempt"
  )
  require_content(
    content,
    %r{actions/workflows/oci-production-build\.yml},
    "#{name} must resolve the reviewed OCI build workflow identity"
  )
  require_content(
    content,
    /oci-image-provenance-\$\{pre_recovery_source_sha\}-\$\{PRE_RECOVERY_BUILD_RUN_ID\}-1/,
    "#{name} must bind recovery to the exact pre-run image artifact"
  )
  require_content(
    content,
    /recover-partial-rollback-stan\.sh/,
    "#{name} must call the reviewed partial rollback recovery operator"
  )
  require_content(
    content,
    %r{git fetch --quiet origin master:refs/remotes/origin/master},
    "#{name} must resolve current master before rollback"
  )
  require_content(
    content,
    /gh api "repos\/\$REPOSITORY\/actions\/workflows\/oci-infrastructure\.yml"/,
    "#{name} must resolve the reviewed OCI infrastructure workflow identity"
  )
  require_content(
    content,
    %r{actions/runs/\$INFRASTRUCTURE_RUN_ID/attempts/1},
    "#{name} must inspect the immutable first-attempt infrastructure provenance"
  )
  require_content(
    content,
    /\[\s*"\$workflow_path"\s*=\s*"\.github\/workflows\/oci-infrastructure\.yml"\s*\]/,
    "#{name} must bind rollback provenance to the reviewed infrastructure workflow path"
  )
  require_content(
    content,
    /\[\s*"\$event"\s*=\s*"workflow_dispatch"\s*\]/,
    "#{name} must trust only manually approved infrastructure runs"
  )
  require_content(
    content,
    /\[\s*"\$head_branch"\s*=\s*"master"\s*\]/,
    "#{name} must reject infrastructure provenance from non-master branches"
  )
  require_content(
    content,
    /\[\s*"\$repository"\s*=\s*"\$REPOSITORY"\s*\]/,
    "#{name} must reject infrastructure provenance from another repository"
  )
  require_content(
    content,
    /\[\s*"\$status"\s*=\s*"completed"\s*\]\s*&&\s*\[\s*"\$conclusion"\s*=\s*"success"\s*\]\s*&&\s*\[\s*"\$attempt"\s*=\s*"1"\s*\]/,
    "#{name} must require successful first-attempt infrastructure provenance"
  )
  require_content(
    content,
    /oci-infrastructure-provenance-\$\{\{\s*inputs\.infrastructure_run_id\s*\}\}-1/,
    "#{name} must download the exact reviewed infrastructure provenance artifact"
  )
  require_content(
    content,
    /run-id:\s*\$\{\{\s*inputs\.infrastructure_run_id\s*\}\}/,
    "#{name} must bind the infrastructure provenance artifact to the reviewed run ID"
  )
  require_content(
    content,
    /OCI_INFRASTRUCTURE_PROVENANCE_FILE:\s*artifacts\/infrastructure\/provenance\.env/,
    "#{name} must pass the downloaded infrastructure provenance to the rollback operator"
  )
  require_content(
    content,
    /\[\s*"\$source_sha"\s*=\s*"\$TARGET_SHA"\s*\]/,
    "#{name} must bind legacy infrastructure provenance to the rollback target"
  )
  require_content(
    content,
    /legacy infrastructure registry authorization is deferred to checksum-bound rollback evidence/,
    "#{name} must defer only legacy registry authorization to immutable rollback evidence"
  )
  require_content(
    content,
    /infrastructure registry evidence is incomplete/,
    "#{name} must reject partially populated infrastructure registry evidence"
  )
  require_content(
    content,
    /oci-production-rollback-\$\{\{\s*github\.run_id\s*\}\}-\$\{\{\s*github\.run_attempt\s*\}\}/,
    "#{name} must upload attempt-bound rollback diagnostics"
  )
  require_content(
    content,
    /capability=legacy-admin-auth-accepted/,
    "#{name} must record an explicit legacy admin-auth rollback capability"
  )
  require_content(
    content,
    /ADMIN_AUTH_CAPABILITY_FILE:\s*artifacts\/admin-auth-capability\.env/,
    "#{name} must bind any legacy admin-auth override to the rollback operator"
  )
  runner_rule_state = %r{
    RULE_STATE_FILE:\s*
    \$\{\{\s*runner\.temp\s*\}\}/betstan-rollback-control/runner-rule\.env
  }x
  unless content.scan(runner_rule_state).length == 2
    fail_inventory(
      "#{name} must preserve the runner-rule state until its always-run cleanup"
    )
  end
  k3s_access_state = %r{
    SESSION_STATE_FILE:\s*
    \$\{\{\s*runner\.temp\s*\}\}/betstan-rollback-control/k3s-access\.env
  }x
  unless content.scan(k3s_access_state).length == 2
    fail_inventory(
      "#{name} must preserve the k3s access state until its always-run cleanup"
    )
  end
  reject_content(
    content,
    %r{artifacts/oci-rollback/(?:runner-rule|k3s-access)\.env},
    "#{name} must keep cleanup state outside the recreated rollback output directory"
  )
  require_content(
    content,
    /if:\s*inputs\.allow_legacy_admin_auth/,
    "#{name} must keep the legacy admin-auth override explicitly opt-in"
  )
end

def validate_ghcr_cache_recovery_workflow!(name, document, content)
  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      baseline_source_sha
      trusted_build_run_id
      trusted_deploy_run_id
      infrastructure_run_id
      resume_recovery_run_id
      confirmation
    ]
  )
  validate_exact_permissions!(
    name,
    document,
    { "actions" => "read", "contents" => "read", "packages" => "write" }
  )
  {
    "RECOVER K3S CACHED BASELINE TO GHCR" => "exact recovery confirmation",
    "recover-k3s-cached-images.sh" => "reviewed cache exporter",
    "oci-production-build.yml" => "historical build provenance",
    "oci-production-deploy.yml" => "historical deployment provenance",
    "oci-infrastructure.yml" => "protected k3s infrastructure provenance",
    "resume_recovery_run_id" => "explicit failed-run resume selector",
    "Download immutable pre-rebind plan selected for resume" => "prior plan recovery",
    "Upload immutable pre-rebind plan before rollout" => "pre-mutation plan persistence",
    "TRANSITION_PHASE: plan" => "non-mutating transition planning",
    "OCI_K3S_RETAIN_TARGET_SSH: \"true\"" => "bounded retained SSH access",
    "GHCR_TOKEN: ${{ github.token }}" => "runner-only GHCR publication token",
    "public-validate" => "credential-retirement health gate",
    "retire-ocir" => "deferred OCIR retirement",
    "TRANSITION_PHASE: retire" => "two-phase transition",
    "group: oci-control-plane" => "control-plane serialization",
    "cancel-in-progress: false" => "non-cancelling recovery serialization"
  }.each do |literal, label|
    require_content(content, /#{Regexp.escape(literal)}/, "#{name} is missing #{label}")
  end
  require_content(
    content,
    /\^\[0-9a-f\]\{40\}\$/,
    "#{name} must validate the historical source SHA"
  )
end

def validate_manual_oci_workflow!(name, document, content)
  triggers = workflow_triggers(document)
  fail_inventory("#{name} must be workflow_dispatch-only") unless triggers.keys == ["workflow_dispatch"]

  dispatch = triggers["workflow_dispatch"]
  inputs = dispatch.is_a?(Hash) ? dispatch["inputs"] : nil
  approved_sha = inputs.is_a?(Hash) ? inputs["approved_sha"] : nil
  unless approved_sha.is_a?(Hash) && approved_sha["required"] == true
    fail_inventory("#{name} must require the approved_sha dispatch input")
  end

  require_content(
    content,
    %r{run-name:\s*.*(?:\$\{\{\s*inputs\.approved_sha\s*\}\}|inputs\.approved_sha)},
    "#{name} run name must identify the approved SHA"
  )
  require_content(
    content,
    %r{ref:\s*\$\{\{\s*inputs\.approved_sha\s*\}\}},
    "#{name} must check out inputs.approved_sha"
  )
  require_content(
    content,
    /github\.run_attempt\s*==\s*1/,
    "#{name} must reject rerun attempts"
  )
  require_content(
    content,
    /(?:GITHUB_REF_NAME["'}\s=]+master|github\.ref_name\s*==\s*['"]master['"])/,
    "#{name} must reject non-master dispatches"
  )
  require_content(
    content,
    /\^\[0-9a-f\]\{40\}\$/,
    "#{name} must validate a complete lowercase SHA"
  )
  require_content(
    content,
    %r{origin/master},
    "#{name} must bind the approved SHA to current master"
  )
  if name == "oci-infrastructure" && document.dig("jobs", "k3s-disk-recovery")
    normalized = Marshal.load(Marshal.dump(document))
    disk = normalized.fetch("jobs").fetch("k3s-disk-recovery")
    checkouts = disk.fetch("steps", []).select do |step|
      step.fetch("uses", "").start_with?("actions/checkout@")
    end
    unless disk.dig("env", "CONTROL_SHA") == "${{ github.sha }}" &&
        disk.dig("env", "SOURCE_SHA") == "${{ inputs.approved_sha }}" &&
        checkouts.length == 1 &&
        checkouts.first.dig("with", "ref") == "${{ github.sha }}"
      fail_inventory("#{name} disk observation must separate current control from baseline")
    end
    binding = "./infra/oci/scripts/bind-infrastructure-prerequisites-stan.sh"
    runs = disk.fetch("steps").map { |step| step["run"] }.compact
    unless runs.any? { |run| run == binding } &&
        runs.any? do |run|
          run.scan(binding).length == 3 &&
            run.include?("configure-k3s-access.sh open") &&
            run.include?("configure-k3s-access.sh cleanup") &&
            run.include?('k3s-node-disk-recovery-stan.sh "$operation"')
        end
      fail_inventory("#{name} disk observation must revalidate control around owned access")
    end
    disk.fetch("env").delete("CONTROL_SHA")
    checkouts.first.fetch("with").delete("ref")
    content = normalized.to_yaml
  end
  reject_content(
    content,
    /\$\{\{\s*github\.sha\s*\}\}/,
    "#{name} must not use the dispatch workflow github.sha"
  )
end

def validate_scheduled_oci_workflow!(name, document, content)
  triggers = workflow_triggers(document)
  expected_triggers = ["schedule", "workflow_dispatch"]
  unless triggers.keys.sort == expected_triggers
    fail_inventory("#{name} must have schedule and workflow_dispatch only")
  end

  def validate_migration_recovery_workflow!(name, document, content)
    triggers = workflow_triggers(document)
    expected_triggers = ["schedule", "workflow_dispatch", "workflow_run"]
    unless triggers.keys.sort == expected_triggers
      fail_inventory(
        "#{name} must have workflow_run, schedule, and workflow_dispatch only"
      )
    end

    schedules = triggers["schedule"]
    unless schedules.is_a?(Array) &&
           schedules.length == 1 &&
           schedules[0].is_a?(Hash) &&
           schedules[0]["cron"] == "*/15 * * * *"
      fail_inventory("#{name} must use the reviewed bounded fifteen-minute schedule")
    end

    workflow_run = triggers["workflow_run"]
    workflows = workflow_run.is_a?(Hash) ? Array(workflow_run["workflows"]) : []
    types = workflow_run.is_a?(Hash) ? Array(workflow_run["types"]) : []
    branches = workflow_run.is_a?(Hash) ? Array(workflow_run["branches"]) : []
    unless workflows == ["oci-migrate"] &&
           types == ["completed"] &&
           branches == ["master"]
      fail_inventory(
        "#{name} must run only after completed master oci-migrate workflows"
      )
    end

    require_content(
      content,
      /vars\.OCI_MIGRATION_RECOVERY_ENABLED\s*==\s*['"]true['"]/,
      "#{name} schedule must retain the explicit false-by-default activation guard"
    )
    require_content(
      content,
      /vars\.OCI_MIGRATION_RECOVERY_ENABLED\s*\|\|\s*['"]false['"]/,
      "#{name} must default the recovery activation guard to false"
    )
    require_content(
      content,
      /OCI_MIGRATION_RECOVERY_ARM_UNTIL_EPOCH/,
      "#{name} schedule must require an explicit bounded arm deadline"
    )
    require_content(
      content,
      /86400/,
      "#{name} schedule arm deadline must be bounded to one day"
    )
    require_content(
      content,
      /github\.event_name\s*==\s*['"]workflow_dispatch['"]/,
      "#{name} must retain an independently approved manual trigger"
    )
    require_content(
      content,
      /github\.event\.workflow_run\.head_branch\s*==\s*['"]master['"]/,
      "#{name} must reject non-master migration completions"
    )
    require_content(
      content,
      /github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/,
      "#{name} must reject migration completions from another repository"
    )
    require_content(
      content,
      /github\.event\.workflow_run\.run_attempt\s*==\s*1/,
      "#{name} must inspect only first-attempt migrations"
    )
    require_content(
      content,
      /actions:\s*write/,
      "#{name} needs only the explicit Actions cancellation permission"
    )
    require_content(
      content,
      /group:\s*azure-migration-recovery/,
      "#{name} must collapse duplicate recovery attempts"
    )
    require_content(
      content,
      /cancel-in-progress:\s*true/,
      "#{name} must collapse duplicate recovery attempts"
    )
    require_content(
      content,
      /secrets\.AZURE_MIGRATION_RECOVERY_CREDENTIALS/,
      "#{name} must use the dedicated Azure stop-only credential"
    )
    reject_content(
      content,
      /secrets\.OCI_MIGRATION_AZURE_CREDENTIALS/,
      "#{name} must not receive the broader migration credential"
    )
    reject_content(
      content,
      /OCI_CI_PRIVATE_KEY_PEM|OCI_K3S_SSH_PRIVATE_KEY|OCI_MIGRATION_AGE_IDENTITY/,
      "#{name} must not receive OCI data-plane credentials"
    )
    reject_content(
      content,
      /\baz\s+aks\s+(?:start|create|update|delete)\b|\baz\s+aks\s+nodepool\b/i,
      "#{name} must never start, create, resize, or delete Azure compute"
    )
    reject_content(
      content,
      /\boci\s+(?:ce|compute|os|bv|lb|network|container|artifacts)\b/i,
      "#{name} must not access OCI"
    )
  end

  schedules = triggers["schedule"]
  unless schedules.is_a?(Array) &&
         schedules.length == 1 &&
         schedules[0].is_a?(Hash) &&
         schedules[0]["cron"] == "*/5 * * * *"
    fail_inventory("#{name} must use the reviewed five-minute schedule")
  end

  dispatch = triggers["workflow_dispatch"]
  inputs = dispatch.is_a?(Hash) ? dispatch["inputs"] : nil
  approved_sha = inputs.is_a?(Hash) ? inputs["approved_sha"] : nil
  unless approved_sha.is_a?(Hash) && approved_sha["required"] == true
    fail_inventory("#{name} must require the approved_sha dispatch input")
  end

  require_content(
    content,
    %r{run-name:\s*.*\$\{\{\s*inputs\.approved_sha\s*},
    "#{name} run name must identify a manual approved SHA"
  )
  require_content(
    content,
    %r{ref:\s*\$\{\{\s*inputs\.approved_sha\s*\}\}},
    "#{name} must check out inputs.approved_sha when manually dispatched"
  )
  require_content(
    content,
    /github\.run_attempt\s*==\s*1/,
    "#{name} must reject rerun attempts"
  )
  require_content(
    content,
    /vars\.OCI_CAPACITY_CATCHER_ENABLED\s*==\s*['"]true['"]/,
    "#{name} schedule must retain the explicit activation kill switch"
  )
  require_content(
    content,
    /github\.event_name\s*==\s*['"]workflow_dispatch['"]/,
    "#{name} must permit an audited manual attempt independently of scheduling"
  )
  require_content(
    content,
    /(?:GITHUB_REF_NAME["'}\s=]+master|github\.ref_name\s*==\s*['"]master['"])/,
    "#{name} must reject non-master executions"
  )
  require_content(
    content,
    /\^\[0-9a-f\]\{40\}\$/,
    "#{name} must validate a complete lowercase SHA"
  )
  require_content(
    content,
    %r{origin/master},
    "#{name} must bind the source SHA to current master"
  )
  reject_content(
    content,
    /\$\{\{\s*github\.sha\s*\}\}/,
    "#{name} must not use the workflow github.sha"
  )
end

def validate_live_data_rollout_workflow!(file, document, content)
  name = "oci-live-data-rollout"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      approved_sha
      build_run_id
      infrastructure_run_id
      checkpoint_source_sha
      disk_checkpoint_run_id
      resume_source_sha
      phase
      prerequisite_run_id
      baseline_recovery_run_id
      baseline_recovery_source_sha
      failed_deploy_run_id
      failed_activation_run_id
      failed_activation_user_id
      held_handoff_run_id
      held_handoff_source_sha
      incident_continuation_run_id
      incident_continuation_authority_sha256
      incident_continuation_control_sha
      incident_continuation_journal_identity_sha256
      incident_continuation_generation
      incident_access_cleanup_lineage_json
      confirmation
    ]
  )
  validate_exact_permissions!(name, document, { "actions" => "read", "contents" => "read" })
  validate_expected_action_pins!(name, content)

  jobs = document["jobs"]
  unless jobs.is_a?(Hash) && jobs.keys == ["rollout"]
    fail_inventory("#{name} must retain exactly its canonical rollout job")
  end
  rollout = jobs["rollout"]
  unless rollout.is_a?(Hash) && rollout["if"] == "github.run_attempt == 1"
    fail_inventory("#{name} rollout job must retain its first-attempt guard")
  end
  steps = rollout["steps"]
  unless steps.is_a?(Array) && steps.length >= 4 &&
         steps.first["name"] == "Validate dispatch phase and confirmation routing"
    fail_inventory("#{name} must validate phase/confirmation routing first")
  end
  route = steps.first["run"].to_s
  expected_pairs = [
    "dry-run|DRY RUN LIVE DATA EXACT SHA",
    "apply-backfills|APPLY LIVE BACKFILLS EXACT SHA",
    "reconcile-risk-accounting|RECONCILE RISK ACCOUNTING EXACT SHA",
    "apply-slip-index|APPLY LIVE SLIP INDEX EXACT SHA",
    "apply-slip-index|CONTINUE SUCCESSFUL HELD LIVE DATA EXACT SHA",
    "apply-slip-index|RESUME APPLIED LIVE DATA EXACT SHA",
    "apply-slip-index|RESUME APPLIED LIVE DATA FROM RELEASED RUNTIME EXACT SHA",
    "apply-slip-index|RESUME APPLIED LIVE DATA AND CLEAN FAILED ACTIVATION EXACT SHA",
    "apply-slip-index|RESUME APPLIED LIVE DATA FROM RELEASED RUNTIME AND CLEAN FAILED ACTIVATION EXACT SHA",
    "incident-restore|RESTORE AUTHENTICATED HELD BASELINE EXACT SHA"
  ].sort
  observed_pairs = route.scan(
    /"((?:dry-run|apply-backfills|apply-slip-index|reconcile-risk-accounting|incident-restore)\|[^"]+)"(?=\s*(?:\||\)))/
  ).flatten.sort
  unless observed_pairs == expected_pairs &&
         route.include?("Invalid live-data phase/confirmation pair") &&
         route.match?(/exit 1/)
    fail_inventory("#{name} phase/confirmation routing is not fail-closed")
  end
  incident_start = steps.index do |step|
    step["name"] == "Verify fixed incident manifest and immutable evidence"
  end
  ordinary_guarded = incident_start && steps[3...incident_start].all? do |step|
    step["if"].to_s.include?("inputs.phase != 'incident-restore'")
  end
  incident_guarded = incident_start && steps[incident_start..].all? do |step|
    step["if"].to_s.include?("inputs.phase == 'incident-restore'")
  end
  unless ordinary_guarded && incident_guarded
    fail_inventory("#{name} ordinary and incident step guards are incomplete")
  end

  {
    "held_handoff_run_id" => "0",
    "held_handoff_source_sha" => "none",
    "incident_continuation_run_id" => "0",
    "incident_continuation_authority_sha256" => "none",
    "incident_continuation_control_sha" => "none",
    "incident_continuation_journal_identity_sha256" => "none",
    "incident_continuation_generation" => "0",
    "incident_access_cleanup_lineage_json" => "[]"
  }.each do |input, neutral|
    definition = workflow_dispatch_inputs(document)[input]
    unless definition.is_a?(Hash) && definition["type"] == "string" &&
           definition["required"] == true && definition["default"] == neutral
      fail_inventory("#{name} #{input} must retain its exact neutral string default")
    end
  end

  phase = workflow_dispatch_inputs(document)["phase"]
  unless phase.is_a?(Hash) &&
         phase["type"] == "choice" &&
         phase["options"] == %w[
           dry-run
           apply-backfills
           apply-slip-index
           reconcile-risk-accounting
           incident-restore
         ]
    fail_inventory("#{name} must expose only the five reviewed rollout phases")
  end

  {
    "DRY RUN LIVE DATA EXACT SHA" => "read-only confirmation",
    "APPLY LIVE BACKFILLS EXACT SHA" => "backfill confirmation",
    "APPLY LIVE SLIP INDEX EXACT SHA" => "index confirmation",
    "RECONCILE RISK ACCOUNTING EXACT SHA" => "accounting reconciliation confirmation",
    "protected_operation=oci-live-data-reconcile-risk-accounting" =>
      "exact-source accounting operation",
    "risk-accounting-reconciliation-stan.js" =>
      "bounded private accounting handoff",
    "--verify-public" => "restored public accounting acceptance",
    "RESTORE AUTHENTICATED HELD BASELINE EXACT SHA" =>
      "bounded incident restoration confirmation",
    "incident_manifest_stan.py" => "fixed incident manifest verification",
    "verify-control-handoff" => "authenticated incident journal control handoff",
    "adopt-active" => "authenticated active successor adoption",
    "cleanup-lineage" => "bounded authority-linked access cleanup",
    "access-cleanup-lineage.json" =>
      "durable bounded access-cleanup obligation",
    "access-lineage-cleanup.json" =>
      "authenticated aggregate access-cleanup receipt",
    "replace-expired-active" => "strict held-lock replacement",
    "oci-live-data-incident-restore-${{ github.run_id }}-${{ github.run_attempt }}" =>
      "non-deployable incident evidence",
    "RESUME APPLIED LIVE DATA EXACT SHA" => "failed-deploy resume confirmation",
    "RESUME APPLIED LIVE DATA AND CLEAN FAILED ACTIVATION EXACT SHA" =>
      "failed-activation cleanup confirmation",
    "oci-production-build.yml" => "exact build provenance",
    "oci-infrastructure.yml" => "exact infrastructure provenance",
    "oci-release-disk-checkpoint-${{ inputs.checkpoint_source_sha }}-${{ inputs.disk_checkpoint_run_id }}-1" =>
      "exact release disk checkpoint binding",
    "k3s_disk_recovery_stan.py" => "repository-fixed release disk checkpoint validation",
    "oci-live-data-rollout.yml" => "phase-chain provenance",
    "oci-ghcr-cache-recovery.yml" => "explicit recovery baseline authority",
    "ghcr-cache-recovery-" => "exact recovery artifact binding",
    "oci-production-rollback.yml" => "protected partial-recovery baseline authority",
    "oci-production-rollback-${BASELINE_RECOVERY_RUN_ID}-1" =>
      "exact partial-recovery artifact binding",
    "validate-partial-recovery-authority-stan.sh" =>
      "partial-recovery evidence validation",
    "EXPECTED_BASELINE_RECOVERY_RUN_ID" => "recovery authority phase-chain binding",
    "protected_operation=oci-live-data-resume-activation" =>
      "fixed failed-activation profile selection",
    "--policy-json \"$policy_json\"" =>
      "shared recursive failed-activation authority validation",
    "cleanup-live-acceptance-slips-stan.sh" =>
      "exact synthetic Slip cleanup",
    "Demote and verify exact retained live-acceptance account" =>
      "failed-activation role cleanup",
    "EXPECTED_AUTH_USER_COUNT=1" =>
      "artifact-bound retained-account cleanup",
    "git merge-base --is-ancestor" => "applied-data ancestry proof",
    "Application path changed after applied data" =>
      "application-change rejection",
    "Verify exact failed-deploy resume state" => "running digest verification",
    "application_change_scope=github-infra-docs-only" =>
      "resume evidence scope",
    "production-run-exclusivity-stan.sh" => "production run exclusivity",
    "baseline-capture-stan.sh" => "before and after rollback baselines",
    "shared-mongo-operation-lock-stan.sh acquire" => "database operation lock acquisition",
    "shared-mongo-operation-lock-stan.sh renew" => "bounded database operation lock renewal",
    "shared-mongo-operation-lock-stan.sh verify" => "database operation lock handoff",
    "shared-mongo-operation-lock-stan.sh release" => "always-run database lock release",
    "live-data-maintenance-stan.sh enter" => "legacy writer quiescence",
    "live-data-maintenance-stan.sh verify-held" => "deploy maintenance handoff",
    "live-betting-data-rollout-stan.sh" => "reviewed data operator",
    "verify-live-betting-data-evidence-stan.sh" => "tamper-evident phase validation"
  }.each do |literal, label|
    require_content(
      content,
      /#{Regexp.escape(literal)}/,
      "#{name} is missing #{label}"
    )
  end

  steps = document.fetch("jobs", {}).fetch("rollout", {}).fetch("steps", [])
  producers = steps.select { |step| step["id"] == "provenance_request" }
  downloads = steps.select { |step| step["name"] == "Download failed deploy protected baseline" }
  binding_error = "#{name} is missing failed-deploy rollback baseline binding"
  fail_inventory(binding_error) unless producers.length == 1 && downloads.length == 1
  producer = producers.first
  download = downloads.first
  expected_download = {
    "name" => "${{ steps.provenance_request.outputs.baseline_artifact_name }}",
    "path" => "artifacts/oci-data-baseline-before",
    "github-token" => "${{ github.token }}",
    "repository" => "${{ github.repository }}",
    "run-id" => "${{ steps.provenance_request.outputs.baseline_run_id }}"
  }
  expected_condition = [
    "inputs.phase != 'incident-restore'",
    "inputs.failed_deploy_run_id != '0'",
    "inputs.failed_activation_run_id == '0'",
    "steps.provenance_request.outputs.resume_maintenance_mode != 'pre-runtime-hold'"
  ].join(" && ")
  unless steps.index(producer) < steps.index(download) &&
         producer["if"] == "inputs.phase != 'incident-restore'" &&
         !producer.key?("continue-on-error") &&
         !download.key?("continue-on-error") &&
         download["uses"].to_s.start_with?("actions/download-artifact@") &&
         download["with"] == expected_download &&
         download["if"].to_s.split.join(" ") == expected_condition
    fail_inventory(binding_error)
  end
  script = producer["run"].to_s
  commands = shell_logical_commands(script)
  validator_calls = commands.select do |command|
    command.include?("./infra/oci/scripts/upstream_run_binding_stan.py")
  end
  native_consumer = <<~'SH'
    validate_run() {
      local workflow_file="$1"
      local run_id="$2"
      local expected_event="$3"
      local expected_sha="$4"
      local expected_conclusion="$5"
      local workflow_id
      workflow_id="$(
        gh api "repos/$REPOSITORY/actions/workflows/$workflow_file" --jq '.id'
      )"
      read -r observed_workflow path event head_sha head_branch repository status conclusion attempt <<<"$(
        gh api "repos/$REPOSITORY/actions/runs/$run_id/attempts/1" \
          --jq '[.workflow_id,.path,.event,.head_sha,.head_branch,.head_repository.full_name,.status,.conclusion,.run_attempt] | @tsv'
      )"
      [ "$observed_workflow" = "$workflow_id" ]
      [ "$path" = ".github/workflows/$workflow_file" ]
      if [ "$workflow_file" = oci-production-deploy.yml ] && [ "$event" = workflow_run ]; then
        ./infra/oci/scripts/upstream_run_binding_stan.py validate-deployment \
          --repository "$REPOSITORY" --subject-sha "$expected_sha" \
          --run-id "$run_id" --conclusion "$expected_conclusion" >/dev/null
      else
        [ "$event" = "$expected_event" ]
      fi
      [ "$head_sha" = "$expected_sha" ]
      [ "$head_branch" = "master" ]
      [ "$repository" = "$REPOSITORY" ]
      [ "$status" = "completed" ]
      [ "$conclusion" = "$expected_conclusion" ]
      [ "$attempt" = "1" ]
    }
  SH
  native_pattern = /^\s*#{native_consumer.split.map { |word| Regexp.escape(word) }.join('\s+')}\s*$/
  native_binding = script.match(native_pattern)
  native_caller = <<~'SH'
    if [ "$FAILED_DEPLOY_RUN_ID" != "0" ] &&
       [ "$FAILED_ACTIVATION_RUN_ID" = "0" ]; then
      validate_run \
        oci-production-deploy.yml "$FAILED_DEPLOY_RUN_ID" \
        workflow_dispatch "$prerequisite_source_sha" failure
  SH
  caller_pattern = /^\s*#{native_caller.split.map { |word| Regexp.escape(word) }.join('\s+')}\s*$/
  caller_binding = script.match(caller_pattern)
  native_arguments = %w[
    ./infra/oci/scripts/upstream_run_binding_stan.py validate-deployment
    --repository $REPOSITORY --subject-sha $expected_sha
    --run-id $run_id --conclusion $expected_conclusion >/dev/null
  ]
  unless validator_calls.length == 2 &&
      Shellwords.shellsplit(validator_calls.last) == native_arguments &&
      script.scan(native_pattern).length == 1 &&
      script.scan(/^\s*(?:function\s+)?validate_run\s*(?:\(\s*\))?\s*\{/).length == 1 &&
      script.scan(caller_pattern).length == 1
    fail_inventory(binding_error)
  end
  expected_validator = %w[
    ./infra/oci/scripts/upstream_run_binding_stan.py validate-all
    --repository $REPOSITORY --policy-json $policy_json --subject-sha $SOURCE_SHA
    --dispatch-inputs $ordinary_dispatch_inputs --runtime-mode $OCI_RUNTIME_MODE
    --result-json $RUNNER_TEMP/live-data-upstream-result.json
    --baseline-dir artifacts/oci-data-baseline-before
    ${continuation_args[@]}
  ]
  sanitizer = <<~'SH'
    ordinary_dispatch_inputs="$(
      jq -c '
        del(
          .incident_continuation_run_id,
          .incident_continuation_authority_sha256,
          .incident_continuation_control_sha,
          .incident_continuation_journal_identity_sha256,
          .incident_continuation_generation,
          .incident_access_cleanup_lineage_json
        )
      ' <<<"$DISPATCH_INPUTS"
    )"
  SH
  continuation = <<~'SH'
    continuation_args=()
    if [ "$HELD_HANDOFF_RUN_ID" != "0" ]; then
      continuation_args=(
        --successor-run-id "$GITHUB_RUN_ID"
        --held-history-file artifacts/oci-live-data-rollout/evidence/held-handoff-history.json
      )
    fi
  SH
  portable_validator = expected_validator[0...-1] + ["${continuation_args[@]+${continuation_args[@]}}"]
  resume_continuation = continuation.sub("fi\n", <<~'SH')
    elif [ "$protected_operation" = "oci-live-data-resume-deploy" ]; then
      continuation_args=(--successor-run-id "$GITHUB_RUN_ID")
    fi
  SH
  publisher = <<~'SH'
    result_binding=failed_deploy_run_id
    [ "$HELD_HANDOFF_RUN_ID" = "0" ] || result_binding=held_handoff_run_id
    jq -er --arg binding "$result_binding" '
      .[$binding] |
      select(type == "object") |
      to_entries[] | "\(.key)=\(.value)"
    ' "$RUNNER_TEMP/live-data-upstream-result.json" >> "$GITHUB_OUTPUT"
  SH
  publisher_pattern = publisher.split.map { |word| Regexp.escape(word) }.join('\s+')
  continuation_binding = nil
  if validator_calls.length == 2
    validator_arguments = Shellwords.shellsplit(validator_calls.first)
    [
      [expected_validator, continuation],
      [portable_validator, resume_continuation]
    ].each do |arguments, body|
      next unless validator_arguments == arguments
      pattern = body.split.map { |word| Regexp.escape(word) }.join('\s+')
      continuation_binding = script.match(/^\s*#{pattern}\s*$/)
      break if continuation_binding
    end
  end
  publication = script.match(/^\s*#{publisher_pattern}\s*$/)
  sanitizer_pattern = sanitizer.split.map { |word| Regexp.escape(word) }.join('\s+')
  sanitizer_binding = script.match(/^\s*#{sanitizer_pattern}\s*$/)
  unless commands.first == "set -euo pipefail" &&
         validator_calls.length == 2 &&
         continuation_binding &&
         continuation_binding.end(0) <= script.index("./infra/oci/scripts/upstream_run_binding_stan.py") &&
         sanitizer_binding &&
         sanitizer_binding.end(0) <= script.index("./infra/oci/scripts/upstream_run_binding_stan.py") &&
         native_binding.begin(0) > script.index("./infra/oci/scripts/upstream_run_binding_stan.py") &&
         native_binding.end(0) < caller_binding.begin(0) &&
         publication &&
         caller_binding.end(0) <= publication.begin(0) &&
         publication.begin(0) > script.index("./infra/oci/scripts/upstream_run_binding_stan.py")
    fail_inventory(binding_error)
  end

  require_content(
    content,
    /group:\s*oci-control-plane/,
    "#{name} must serialize with the OCI control plane"
  )
  require_content(
    content,
    /cancel-in-progress:\s*false/,
    "#{name} must never cancel an in-flight data operation"
  )
  require_content(
    content,
    /expected_phase=apply-backfills/,
    "#{name} must chain the Slip index phase to completed backfills"
  )
end

def validate_live_betting_activation_workflow!(file, document, content)
  name = "oci-live-betting-activate"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      approved_sha
      build_run_id
      infrastructure_run_id
      deployment_run_id
      confirmation
    ]
  )
  validate_exact_permissions!(name, document, { "actions" => "read", "contents" => "read" })
  validate_expected_action_pins!(name, content)

  {
    "ACTIVATE OCI LIVE BETTING" => "exact activation confirmation",
    "oci-production-build.yml" => "exact build provenance",
    "oci-infrastructure.yml" => "exact infrastructure provenance",
    "oci-production-deploy.yml" => "exact dark deployment provenance",
    "oci-live-readiness-" => "dark readiness evidence",
    "live-betting-control-stan.sh" => "reviewed flag operator",
    "ACTION: activate" => "explicit activation action",
    "LIVE_ACTIVATION_LEASE_SECONDS" => "bounded activation lease",
    "activation_state=leased" => "leased pre-commit provenance",
    "accepted.env" => "leased pre-commit evidence file",
    "COMMIT OCI LIVE BETTING" => "exact permanent activation confirmation",
    "ACTION: commit" => "post-acceptance activation commit",
    "ACTION: disable" => "automatic failure disable action",
    "steps.accepted.outcome != 'success'" => "failure-triggered disable gate",
    "steps.accepted_evidence_upload.outcome != 'success'" => "accepted-evidence failure disable gate",
    "steps.commit_preflight.outcome != 'success'" => "commit preflight failure gate",
    "steps.commit.outcome != 'success'" => "commit failure disable gate",
    "oci-live-activation-accepted-" => "protected pre-commit activation evidence",
    "activation_state=committed" => "final committed provenance",
    "post_commit_status=" => "explicit post-commit handling",
    "workflow_result=" => "final workflow outcome provenance",
    "runtime_fingerprint" => "deployment-to-infrastructure runtime binding",
    "infrastructure_provenance_sha256" => "exact infrastructure artifact binding",
    "revalidate-live-activation-stan.sh" => "immediate master and provenance revalidation",
    "ROLLBACK_BASELINE_FILE" => "dark rollback baseline validation",
    "LIVE_ACCEPTANCE_USERNAME: betstan-e2e-protected-v2" =>
      "dedicated reusable validation account",
    'LIVE_ACCEPTANCE_PASSWORD: ${{ secrets.LIVE_ACCEPTANCE_PASSWORD }}' =>
      "protected reusable-account credential",
    "Resolve reusable validation account" => "login-or-create account resolution",
    "node dist/scripts/SetUserRole.js" => "compiled reusable administrator operator",
    "cleanup-live-acceptance-slips-stan.sh" =>
      "reusable account Slip cleanup",
    "Revoke and clean reusable validation account" =>
      "reusable account privilege revocation",
    '.id == $user_id and .email == $username and .role == "USER"' =>
      "retained low-privilege identity verification",
    "playwright-live-acceptance.config.js" => "production browser acceptance",
    "service-ops-stan.sh" => "sanitized runtime log inspection"
  }.each do |literal, label|
    require_content(
      content,
      /#{Regexp.escape(literal)}/,
      "#{name} is missing #{label}"
    )
  end

  credential_binding =
    'LIVE_ACCEPTANCE_PASSWORD: ${{ secrets.LIVE_ACCEPTANCE_PASSWORD }}'
  unless content.scan(credential_binding).length == 4
    fail_inventory(
      "#{name} must scope the protected reusable-account credential to four exact steps"
    )
  end
  job_env = document.dig("jobs", "activate-and-validate", "env")
  if job_env.is_a?(Hash) && job_env.key?("LIVE_ACCEPTANCE_PASSWORD")
    fail_inventory(
      "#{name} must not expose the reusable-account credential at job scope"
    )
  end

  reject_content(
    content,
    /node dist\/scripts\/DeleteUser\.js/,
    "#{name} must retain the reusable validation account"
  )

  require_content(
    content,
    /group:\s*oci-control-plane/,
    "#{name} must serialize with the OCI control plane"
  )
  require_content(
    content,
    /cancel-in-progress:\s*false/,
    "#{name} must never cancel an in-flight activation"
  )
  if content.scan("revalidate-live-activation-stan.sh").length < 3
    fail_inventory(
      "#{name} must revalidate before mutation, acceptance, and permanent activation"
    )
  end

  accepted_evidence_position = content.index("- name: Write accepted activation lease evidence")
  accepted_upload_position =
    content.index("- name: Upload protected accepted activation evidence")
  commit_revalidation_position =
    content.index("- name: Revalidate release head before permanent activation")
  commit_position = content.index("- name: Commit accepted live activation")
  final_provenance_position = content.index("- name: Write final activation provenance")
  evidence_position = content.index("- name: Upload protected activation evidence")
  unless accepted_evidence_position &&
      accepted_upload_position &&
      commit_revalidation_position &&
      commit_position &&
      final_provenance_position &&
      evidence_position &&
      accepted_evidence_position < accepted_upload_position &&
      accepted_upload_position < commit_revalidation_position &&
      commit_revalidation_position < commit_position &&
      commit_position < final_provenance_position &&
      final_provenance_position < evidence_position
    fail_inventory(
      "#{name} must lease before revalidation and upload final evidence after the permanent activation state is written"
    )
  end
  if content.scan("!cancelled()").length < 3
    fail_inventory(
      "#{name} must block accepted-evidence upload, permanent preflight, and commit after cancellation"
    )
  end
end

def validate_live_betting_disable_workflow!(file, document, content)
  name = "oci-live-betting-disable"
  unless File.basename(file) == "#{name}.yml"
    fail_inventory("#{name} must use .github/workflows/#{name}.yml")
  end

  validate_dispatch_only_workflow!(name, document)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[approved_sha deployment_run_id infrastructure_run_id confirmation]
  )
  validate_exact_permissions!(name, document, { "actions" => "read", "contents" => "read" })
  validate_expected_action_pins!(name, content)

  {
    "DISABLE OCI LIVE BETTING" => "exact disable confirmation",
    "oci-production-deploy.yml" => "exact deployment provenance",
    "oci-infrastructure.yml" => "exact infrastructure provenance",
    "authorize-github-runner.sh authorize" => "exact runner authorization",
    "revoke-github-runner.sh" => "always-run runner revocation",
    "configure-k3s-access.sh open" => "k3s runner authorization",
    "configure-k3s-access.sh cleanup" => "always-run k3s access cleanup",
    "runtime_fingerprint" => "deployment-to-infrastructure runtime binding",
    "infrastructure_provenance_sha256" => "exact infrastructure artifact binding",
    "merge-base --is-ancestor" => "deployed-master ancestry validation",
    "live-betting-control-stan.sh" => "reviewed flag operator",
    "ACTION: disable" => "explicit disable action",
    "MODE=rollback-drain" => "live-aware drain gate",
    "live betting did not drain within 20 minutes" => "bounded drain timeout",
    "steps.disable.outcome != 'success'" => "workflow-level dark reassertion",
    "service-ops-stan.sh" => "sanitized runtime diagnostics",
    "oci-live-betting-disable-" => "attempt-bound disable evidence"
  }.each do |literal, label|
    require_content(
      content,
      /#{Regexp.escape(literal)}/,
      "#{name} is missing #{label}"
    )
  end

  disable_steps = document.dig("jobs", "disable-and-drain", "steps")
  deployment_image_validation_steps =
    if disable_steps.is_a?(Array)
      disable_steps.select do |step|
        step.is_a?(Hash) &&
          step["name"] == "Validate deployment image provenance"
      end
    else
      []
    end
  exact_image_validation = <<~'SH'.chomp
    set -euo pipefail
    provenance=artifacts/deployment/provenance.txt
    images=artifacts/deployment/images.tsv
    producer=infra/oci/scripts/build-images.sh
    [ -s "$provenance" ]
    [ -s "$images" ]
    [ -s "$producer" ]
    [ "$(grep -c '^image_provenance_sha256=' "$provenance")" = "1" ]
    recorded_images_sha256="$(
      sed -n 's/^image_provenance_sha256=//p' "$provenance"
    )"
    [[ "$recorded_images_sha256" =~ ^[0-9a-f]{64}$ ]]
    [ "$(sha256sum "$images" | awk '{print $1}')" = "$recorded_images_sha256" ]
    [ "$(grep -c '^services=(' "$producer")" = "1" ]
    producer_services="$(sed -n 's/^services=(\(.*\))$/\1/p' "$producer")"
    case "$producer_services" in
      "auth bet backoffice client event gamemaster moderation resulting slip")
        expected_count=9
        expected_services="auth backoffice bet client event gamemaster moderation resulting slip"
        ;;
      "auth bet backoffice client event gamemaster moderation resulting slip telemetry")
        expected_count=10
        expected_services="auth backoffice bet client event gamemaster moderation resulting slip telemetry"
        ;;
      *)
        exit 1
        ;;
    esac
    [ "$(wc -l < "$images" | tr -d ' ')" = "$expected_count" ]
    observed_services="$(cut -f1 "$images" | LC_ALL=C sort | paste -sd' ' -)"
    [ "$observed_services" = "$expected_services" ]
    awk -F '\t' \
      -v expected_count="$expected_count" \
      -v expected_repository="ghcr.io/vasilyevstan/betstan-images" '
      NF != 5 { exit 1 }
      $2 != expected_repository { exit 1 }
      $3 != $2 "@" $4 { exit 1 }
      $4 !~ /^sha256:[0-9a-f]{64}$/ { exit 1 }
      $5 !~ /^sha256:[0-9a-f]{64}$/ { exit 1 }
      END { if (NR != expected_count) exit 1 }
    ' "$images"
  SH
  unless deployment_image_validation_steps.length == 1 &&
      deployment_image_validation_steps.first["run"].is_a?(String) &&
      deployment_image_validation_steps.first.keys.sort == %w[name run] &&
      deployment_image_validation_steps.first["run"].chomp ==
        exact_image_validation
    fail_inventory(
      "#{name} must enforce exact generation-bound deployment image validation"
    )
  end

  require_content(
    content,
    /group:\s*oci-control-plane/,
    "#{name} must serialize with the OCI control plane"
  )
  require_content(
    content,
    /cancel-in-progress:\s*false/,
    "#{name} must never cancel an in-flight disable or drain"
  )
end

def validate_oci_production_deploy_binding!(name, document, content)
  validate_manual_oci_workflow!(name, document, content)
  validate_required_workflow_dispatch_inputs!(
    name,
    document,
    %w[
      approved_sha
      build_run_id
      infrastructure_run_id
      data_run_id
      checkpoint_source_sha
      disk_checkpoint_run_id
      baseline_recovery_run_id
      baseline_recovery_source_sha
      confirmation
    ]
  )
  {
    "infrastructure_run_id=%s" => "infrastructure run binding",
    "infrastructure_run_attempt=1" => "first-attempt infrastructure binding",
    "infrastructure_provenance_sha256=%s" => "infrastructure artifact digest binding",
    "checkpoint_source_sha=%s" => "checkpoint source binding",
    "disk_checkpoint_run_id=%s" => "checkpoint producer binding",
    "disk_checkpoint_sha256=%s" => "checkpoint checksum binding",
    "disk_checkpoint_disposition=%s" => "checkpoint disposition binding",
    "oci-release-disk-checkpoint-${{ inputs.checkpoint_source_sha }}-${{ inputs.disk_checkpoint_run_id }}-1" =>
      "exact release disk checkpoint artifact binding",
    "k3s_disk_recovery_stan.py" => "repository-fixed release disk checkpoint validation",
    ".github/workflows/oci-production-rollback.yml" => "partial-recovery workflow binding",
    "oci-production-rollback-${BASELINE_RECOVERY_RUN_ID}-1" => "partial-recovery artifact binding",
    "validate-rollback-baseline-stan.sh" => "executable pre-deploy rollback validation",
    "SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS" => "bounded deploy lock lease",
    "shared-mongo-operation-lock-stan.sh renew" => "deploy lock lease renewal",
    "steps.handoff.outcome == 'success'" => "verified handoff recovery",
    "steps.release_runtime.outcome != 'success'" => "incomplete deploy maintenance recovery"
  }.each do |literal, label|
    require_content(
      content,
      /#{Regexp.escape(literal)}/,
      "#{name} is missing #{label}"
    )
  end

  lines = content.lines
  acquire_indexes = lines.each_index.select do |index|
    lines[index].include?("shared-mongo-operation-lock-stan.sh acquire")
  end
  unless acquire_indexes.length == 1
    fail_inventory("#{name} must have exactly one post-failure deploy-lock reacquisition path")
  end
  acquire_indexes.each do |index|
    invocation = lines[[index - 14, 0].max..index].join
    unless invocation.include?(
      'LOCK_LEASE_SECONDS="$SHARED_MONGO_DEPLOY_LOCK_LEASE_SECONDS"'
    ) && invocation.include?("if ! NAMESPACE=")
      fail_inventory(
        "#{name} deploy-lock reacquisition must be bounded and guarded by failed exact-lock verification"
      )
    end
  end
  renew_count = lines.count do |line|
    line.include?("shared-mongo-operation-lock-stan.sh renew")
  end
  unless renew_count == 2
    fail_inventory("#{name} must renew each verified deploy-lock path exactly once")
  end

  ordered_steps = [
    "Verify transferred database lock and maintenance fence",
    "Validate executable pre-deploy rollback baseline",
    "Revalidate held release disk checkpoint before lock renewal",
    "Renew exact transferred database lock",
    "Deploy immutable images sequentially",
    "Run protected OCI cluster validation loop",
    "Revalidate held release disk checkpoint after protected health",
    "Release transferred lock after protected validation",
    "Release live data maintenance fence"
  ]
  positions = ordered_steps.map { |step| content.index("- name: #{step}") }
  unless positions.all? && positions.each_cons(2).all? { |left, right| left < right }
    fail_inventory(
      "#{name} must preserve verify, baseline, checkpoint, renew, deploy, health, checkpoint, lock, fence ordering"
    )
  end
  initial_deploy = positions.fetch(4)
  if content[0...initial_deploy].include?("shared-mongo-operation-lock-stan.sh acquire")
    fail_inventory("#{name} must not acquire a replacement lock before deployment")
  end
end

def normalized_native_deploy_binding!(name, document, content)
  triggers = workflow_triggers(document)
  jobs = document.fetch("jobs", {})
  return unless triggers.key?("workflow_run") || (jobs.is_a?(Hash) && jobs.key?("resolve"))

  error = "#{name} native deploy binding is invalid"
  expected_trigger = {
    "workflows" => ["oci-live-data-rollout"],
    "types" => ["completed"], "branches" => ["master"]
  }
  title = <<~'TITLE'.chomp
    oci-deploy ${{ inputs.approved_sha || github.event.workflow_run.head_sha }}${{ github.event_name == 'workflow_run' && format(' data-{0}', github.event.workflow_run.id) || '' }}
  TITLE
  unless triggers.keys.sort == %w[workflow_dispatch workflow_run] &&
      triggers["workflow_run"] == expected_trigger &&
      document["run-name"] == title &&
      document["permissions"] == { "actions" => "read", "contents" => "read" } &&
      document["concurrency"] == { "group" => "oci-control-plane", "cancel-in-progress" => false } &&
      jobs.is_a?(Hash) && jobs.keys == %w[resolve deploy public-validate] &&
      jobs.values.all? { |job| job.is_a?(Hash) }
    fail_inventory(error)
  end
  resolver_condition = <<~'IF'.split.join(" ")
    github.run_attempt == 1 &&
    (github.event_name == 'workflow_dispatch' ||
     (github.event.workflow_run.conclusion == 'success' &&
      github.event.workflow_run.display_title == format('oci-live-data apply-slip-index {0}', github.event.workflow_run.head_sha) &&
      github.event.workflow_run.event == 'workflow_dispatch' &&
      github.event.workflow_run.head_branch == 'master' &&
      github.event.workflow_run.head_repository.full_name == github.repository &&
      github.event.workflow_run.run_attempt == 1))
  IF
  resolver_script = <<~'SH'
    set -euo pipefail
    [ "$GITHUB_REF_NAME" = master ]
    [ "$GITHUB_RUN_ATTEMPT" = 1 ]
    [ "$GITHUB_SHA" = "$(gh api "repos/$REPOSITORY/git/ref/heads/master" --jq '.object.sha')" ]
    if [ "$EVENT_NAME" = workflow_run ]; then
      resolved="$(
        ./infra/oci/scripts/upstream_run_binding_stan.py resolve-deploy \
          --repository "$REPOSITORY" \
          --subject-sha "$GITHUB_SHA" \
          --upstream-run-id "$UPSTREAM_RUN_ID" \
          --event-file "$GITHUB_EVENT_PATH"
      )"
    else
      [ "$EVENT_NAME" = workflow_dispatch ]
      resolved="$(jq -ce . <<<"$DISPATCH_INPUTS")"
    fi
    printf 'deploy_inputs=%s\n' "$resolved" >> "$GITHUB_OUTPUT"
  SH
  expected_resolver = {
    "if" => resolver_condition, "runs-on" => "ubuntu-latest", "timeout-minutes" => 10,
    "permissions" => { "actions" => "read", "contents" => "read" },
    "outputs" => { "deploy_inputs" => "${{ steps.resolve.outputs.deploy_inputs }}" },
    "steps" => [
      {
        "name" => "Checkout immutable workflow source without credentials",
        "uses" => "actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09",
        "with" => { "ref" => "${{ github.sha }}", "persist-credentials" => false }
      },
      {
        "name" => "Resolve final data handoff", "id" => "resolve",
        "env" => {
          "GH_TOKEN" => "${{ github.token }}", "REPOSITORY" => "${{ github.repository }}",
          "EVENT_NAME" => "${{ github.event_name }}", "DISPATCH_INPUTS" => "${{ toJSON(inputs) }}",
          "UPSTREAM_RUN_ID" => "${{ github.event.workflow_run.id }}"
        },
        "run" => resolver_script
      }
    ]
  }
  resolver = jobs["resolve"].dup
  resolver["if"] = resolver["if"].to_s.split.join(" ")
  unless resolver == expected_resolver &&
      jobs["deploy"]["needs"] == "resolve" &&
      jobs["deploy"]["if"] == "github.run_attempt == 1" &&
      jobs["public-validate"]["needs"] == %w[resolve deploy] &&
      jobs["public-validate"]["if"] == "github.run_attempt == 1 && needs.deploy.result == 'success'"
    fail_inventory(error)
  end
  bindings = %w[
    SOURCE_SHA BUILD_RUN_ID INFRASTRUCTURE_RUN_ID DATA_RUN_ID
    CHECKPOINT_SOURCE_SHA DISK_CHECKPOINT_RUN_ID
    BASELINE_RECOVERY_RUN_ID BASELINE_RECOVERY_SOURCE_SHA CONFIRMATION
  ].to_h { |variable| [variable, variable == "SOURCE_SHA" ? "approved_sha" : variable.downcase] }
  bindings.each do |variable, input|
    unless jobs["deploy"].dig("env", variable) == "${{ fromJSON(needs.resolve.outputs.deploy_inputs).#{input} }}"
      fail_inventory(error)
    end
  end
  unless jobs["deploy"].dig("env", "DISPATCH_INPUTS") == "${{ needs.resolve.outputs.deploy_inputs }}"
    fail_inventory(error)
  end
  %w[deploy public-validate].each do |job_name|
    job = jobs[job_name]
    if workflow_scalar_values(job).any? { |value| value.match?(/\$\{\{[^}]*\binputs\./) }
      fail_inventory(error)
    end
    checkouts = job.fetch("steps", []).select { |step| step.fetch("uses", "").start_with?("actions/checkout@") }
    expected_ref = job_name == "deploy" ? "${{ env.SOURCE_SHA }}" :
      "${{ fromJSON(needs.resolve.outputs.deploy_inputs).approved_sha }}"
    fail_inventory(error) unless checkouts.length == 1 && checkouts.first.dig("with", "ref") == expected_ref
    job.fetch("steps").each do |step|
      bindings.each do |variable, input|
        next unless step.fetch("env", {}).key?(variable)
        unless step.dig("env", variable) == "${{ fromJSON(needs.resolve.outputs.deploy_inputs).#{input} }}"
          fail_inventory(error)
        end
      end
      if step.fetch("env", {}).key?("DISPATCH_INPUTS") &&
          step.dig("env", "DISPATCH_INPUTS") != "${{ needs.resolve.outputs.deploy_inputs }}"
        fail_inventory(error)
      end
    end
  end
  identities = jobs["public-validate"].fetch("steps").select { |step| step["name"] == "Validate public-check identity" }
  unless identities.length == 1 &&
      identities.first.dig("env", "SOURCE_SHA") == "${{ fromJSON(needs.resolve.outputs.deploy_inputs).approved_sha }}"
    fail_inventory(error)
  end

  # Only the exact read-only resolver is excluded from protected-job/manual checks.
  normalized = Marshal.load(Marshal.dump(document))
  normalized.delete(true)
  normalized["on"] = { "workflow_dispatch" => triggers["workflow_dispatch"] }
  normalized["jobs"].delete("resolve")
  resolver_block = /^  resolve:\n.*?(?=^  deploy:\n)/m
  fail_inventory(error) unless content.scan(resolver_block).length == 1
  normalized_content = content.sub(resolver_block, "")
  bindings.each do |variable, input|
    normalized_content = normalized_content.gsub(
      "${{ fromJSON(needs.resolve.outputs.deploy_inputs).#{input} }}", "${{ inputs.#{input} }}"
    ).gsub(
      "${{ env.#{variable} }}", "${{ inputs.#{input} }}"
    )
  end
  normalized_content = normalized_content.gsub(
    "${{ needs.resolve.outputs.deploy_inputs }}", "${{ toJSON(inputs) }}"
  )
  [normalized, normalized_content]
end

def validate_single_job_release_workflow!(name, document, content)
  validate_manual_oci_workflow!(name, document, content)
  validate_expected_action_pins!(name, content)
  jobs = document["jobs"]
  unless jobs.is_a?(Hash) && jobs.keys == ["release"]
    fail_inventory("#{name} must use one release job")
  end
  unless document["concurrency"] == { "group" => "oci-control-plane", "cancel-in-progress" => false }
    fail_inventory("#{name} must serialize on the non-cancelling oci-control-plane group")
  end
  reject_content(
    content,
    /upstream_run_binding_stan|gh\s+workflow\s+(?:enable|disable)|copilot[-_]cli/,
    "#{name} must not use cross-run binding, workflow toggling or the CLI authority layer"
  )
end

def validate_oci_workflow!(name, file, document, content)
  expected_file = "#{name}.yml"
  unless File.basename(file) == expected_file
    fail_inventory("#{name} must use .github/workflows/#{expected_file}")
  end

  native_deploy = normalized_native_deploy_binding!(name, document, content) if name == "oci-production-deploy"
  validate_environment!(name, native_deploy ? native_deploy.first : document)
  reject_content(
    content,
    /(?:^|:)latest(?:\s|$)/i,
    "#{name} must not use a mutable latest image tag"
  )

  if name == "oci-production-build"
    triggers = workflow_triggers(document)
    fail_inventory("#{name} must be workflow_run-only") unless triggers.keys == ["workflow_run"]

    workflow_run = triggers["workflow_run"]
    workflows = workflow_run.is_a?(Hash) ? Array(workflow_run["workflows"]) : []
    types = workflow_run.is_a?(Hash) ? Array(workflow_run["types"]) : []
    unless workflows.sort == ["ghcr-package-management", "production-build"] &&
        types == ["completed"]
      fail_inventory(
        "#{name} must run only after completed production-build or repair-authority workflows"
      )
    end

    require_content(
      content,
      /\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}/,
      "#{name} must use the upstream workflow_run head SHA"
    )
    require_content(
      content,
      %r{ref:\s*\$\{\{\s*github\.event\.workflow_run\.head_sha\s*\}\}},
      "#{name} must check out the upstream workflow_run head SHA"
    )
    reject_content(
      content,
      /\$\{\{\s*github\.sha\s*\}\}/,
      "#{name} must not use the downstream workflow github.sha"
    )
    {
      "conclusion" => "success",
      "event" => "push",
      "head_branch" => "master",
      "head_repository.full_name" => "github.repository",
      "run_attempt" => "1"
    }.each do |field, value|
      require_content(
        content,
        /github\.event\.workflow_run\.#{Regexp.escape(field)}\s*==\s*['"]?#{Regexp.escape(value)}['"]?/,
        "#{name} must validate upstream #{field}=#{value}"
      )
    end
    require_content(
      content,
      /github\.run_attempt\s*==\s*1/,
      "#{name} must reject downstream rerun attempts"
    )
    require_content(
      content,
      /REPAIR_EXISTING_TAGS:\s*\$\{\{\s*steps\.trust\.outputs\.repair_mode\s*\}\}/,
      "#{name} must bind partial-tag adoption to reviewed repair evidence"
    )
  elsif name == "oci-production-rollback"
    validate_oci_rollback_workflow!(file, document, content)
  elsif name == "oci-capacity-acquire"
    validate_scheduled_oci_workflow!(name, document, content)
  elsif name == "oci-migration-recovery"
    validate_migration_recovery_workflow!(name, document, content)
  elsif name == "oci-live-data-rollout"
    validate_live_data_rollout_workflow!(file, document, content)
  elsif name == "oci-live-betting-activate"
    validate_live_betting_activation_workflow!(file, document, content)
  elsif name == "oci-live-betting-disable"
    validate_live_betting_disable_workflow!(file, document, content)
  elsif name == "oci-production-deploy"
    validate_oci_production_deploy_binding!(name, *(native_deploy || [document, content]))
  elsif name == "oci-ghcr-cache-recovery"
    validate_ghcr_cache_recovery_workflow!(name, document, content)
  elsif name == "oci-release"
    validate_single_job_release_workflow!(name, document, content)
  else
    validate_manual_oci_workflow!(name, document, content)
  end

  return if ["oci-migrate", "oci-migration-recovery"].include?(name)

  validate_non_migration_secrets!(name, content)
  reject_content(
    content,
    %r{
      azure/(?:login|CLI|aks-set-context)@|
      \baz\s+(?:login|account|aks\s+get-credentials)\b
    }ix,
    "#{name} must not receive Azure credentials"
  )
end

documents = {}
workflow_files = Dir.children(directory).sort.each_with_object([]) do |entry, files|
  next unless entry.end_with?(".yml", ".yaml")

  file = File.join(directory, entry)
  files << file if File.file?(file)
end

names = workflow_files.each_with_object([]) do |file, result|
  normalized_filename = File.basename(file).unicode_normalize(:nfc).downcase
  if %w[tests-telemetry.yml tests-telemetry.yaml].include?(normalized_filename)
    fail_inventory("tests-telemetry workflow is forbidden: #{File.basename(file)}")
  end

  content = File.read(file)
  document = YAML.safe_load(content, aliases: true) || {}
  next unless document.is_a?(Hash)

  name = document["name"] || File.basename(file, File.extname(file))
  if name.is_a?(String) &&
      name.unicode_normalize(:nfc).downcase == "tests-telemetry"
    fail_inventory("tests-telemetry workflow is forbidden: #{File.basename(file)}")
  end
  fail_inventory("duplicate workflow identity: #{name}") if documents.key?(name)

  documents[name] = [file, document, content]
  triggers = workflow_triggers(document)

  push_master = false
  if triggers.key?("push")
    push = triggers["push"]
    push_master =
      if push.nil?
        true
      elsif push.is_a?(Hash)
        branches = push["branches"]
        branches.nil? || Array(branches).include?("master")
      else
        true
      end
  end

  workflow_run = triggers["workflow_run"]
  chained_production =
    workflow_run.is_a?(Hash) &&
    Array(workflow_run["workflows"]).any? do |workflow|
      ["production-build", "oci-production-build"].include?(workflow)
    end

  npm_package_command = !npm_package_mutation_invocations(document).empty?
  npm_publication_credential = workflow_scalar_values(document).any? do |value|
    value.match?(
      /\bsecrets\s*(?:\.\s*NPM_TOKEN\b|\[\s*['"]NPM_TOKEN['"]\s*\])/i
    )
  end
  package_mutation = npm_package_command || npm_publication_credential
  if package_mutation && !PACKAGE_WORKFLOWS.include?(name)
    fail_inventory(
      "#{name} (#{File.basename(file)}) must not use npm publication commands " \
      "or NPM_TOKEN; only common-package-publish.yml may publish packages"
    )
  end

  production_capable = package_mutation || content.match?(
    %r{
      production-(?:automatic|emergency)|
      infra/k8s-prod|
      docker/build-push-action|
      kubectl\s+(?:apply|set\ image)|
      deploy-stan\.sh|
      terraform\s+apply|
      uses:\s*\./\.github/workflows/|
      infra/oci|
      [a-z0-9.-]+\.ocir\.io|
      \boci\s+(?:setup|ce|compute|iam|os|bv|lb|network|container|artifacts)\b|
      secrets\s*(?:\.\s*(?:AZURE[A-Z0-9_]*|ARM[A-Z0-9_]*|ACR[A-Z0-9_]*|
        RESOURCE_GROUP|CLUSTER_NAME|
        OCI[A-Z0-9_]*|OCIR[A-Z0-9_]*)\b|\[)
    }ix
  ) || OCI_WORKFLOWS.include?(name) || PACKAGE_WORKFLOWS.include?(name)
  manual_production = triggers.key?("workflow_dispatch")
  scheduled_production = triggers.key?("schedule")

  next unless production_capable &&
              (push_master || chained_production || manual_production || scheduled_production)

  result << name
end

names = names.sort.uniq
unless names == REQUIRED_SET
  fail_inventory(
    "expected #{REQUIRED_SET.join(",")}; found #{names.join(",")}"
  )
end

file, document, content = documents.fetch("production-rollback")
validate_azure_rollback_workflow!(file, document, content)

PACKAGE_WORKFLOWS.each do |name|
  file, document, content = documents.fetch(name)
  validate_common_package_publish_workflow!(file, document, content)
end

OCI_WORKFLOWS.each do |name|
  file, document, content = documents.fetch(name)
  validate_oci_workflow!(name, file, document, content)
end

puts names
