# Adds a unit test target and a UI test target to an Xcode project, or repairs ones that are
# declared but have no tests. A target that has tests stays as it is. Prints one JSON report. Safe
# to run again: the second run changes nothing.
#
#   ruby ios-test-targets.rb --project PATH.xcodeproj --app TARGET [--scheme NAME] [--only unit|ui]
#     [--launch-arg ARG ...]
#
# --launch-arg is handed to the app when it hosts the unit tests, such as the switch that keeps a
# test run off live services. UI tests pass their own launch arguments.
#
# Needs the xcodeproj gem, the library CocoaPods edits projects with.
require "json"
require "optparse"
require "xcodeproj"

# The first project format whose folders can list their own files, so a new test file needs no edit here.
SYNCED_FOLDERS_FORMAT = 70
TEST_SOURCES = "*.{swift,m,mm}"
# Swift's `import XCTest`, `import Testing` and the Quick and Nimble libraries; Objective-C's
# `@import XCTest;` and `#import <XCTest/...>`.
TEST_IMPORT = %r{import\s+(XCTest|Testing|Quick|Nimble)\b|#import\s+<XCTest/}

UNIT = { suffix: "Tests", type: :unit_test_bundle }.freeze
UI = { suffix: "UITests", type: :ui_test_bundle }.freeze
PRODUCT_TYPES = {
  unit_test_bundle: "com.apple.product-type.bundle.unit-test",
  ui_test_bundle: "com.apple.product-type.bundle.ui-testing",
}.freeze

def parse_options(argv)
  options = { only: nil, scheme: nil, launch_args: [] }
  OptionParser.new do |o|
    o.on("--project PATH") { |v| options[:project] = v }
    o.on("--app TARGET") { |v| options[:app] = v }
    o.on("--scheme NAME") { |v| options[:scheme] = v }
    o.on("--launch-arg=ARG") { |v| options[:launch_args] << v }
    o.on("--only KIND", %w[unit ui]) { |v| options[:only] = v }
  end.parse!(argv)
  abort "--project and --app are required" unless options[:project] && options[:app]
  options
end

def setting(app, config_name, key)
  value = app.resolved_build_setting(key, true)[config_name]
  value.to_s.empty? ? nil : value
end

# The app's product name. A name built from $(TARGET_NAME) resolves to nothing here: it is the target's.
def product_name(app, config_name)
  name = setting(app, config_name, "PRODUCT_NAME")
  name.nil? || name.include?("$(") ? app.name : name
end

# The target that already tests this app: the app's dependant when there is one, else by name.
def find_test_target(project, app, kind)
  same_type = project.native_targets.select { |t| t.product_type == PRODUCT_TYPES[kind[:type]] }
  same_type.find { |t| t.dependencies.any? { |d| d.target == app } } ||
    same_type.find { |t| t.name == "#{app.name}#{kind[:suffix]}" }
end

def synced_groups(target)
  target.respond_to?(:file_system_synchronized_groups) ? target.file_system_synchronized_groups.to_a : []
end

def source_files(project, folder)
  Dir[File.join(project.project_dir, folder, "**", TEST_SOURCES)].sort
end

def attach_folder(project, target, folder)
  return if synced_groups(target).any? { |g| g.path == folder }
  if project.object_version.to_i >= SYNCED_FOLDERS_FORMAT
    group = project.new(Xcodeproj::Project::Object::PBXFileSystemSynchronizedRootGroup)
    group.path = folder
    group.source_tree = "<group>"
    project.main_group.children << group
    target.file_system_synchronized_groups << group
  else
    group = project.main_group.children.find { |g| g.display_name == folder } ||
            project.main_group.new_group(folder, folder)
    known = target.source_build_phase.files_references.compact.map { |f| f.real_path.to_s }
    source_files(project, folder).each do |path|
      next if known.include?(path)
      target.add_file_references([group.new_file(path)])
    end
  end
end

def configure(target, app, kind)
  target.build_configurations.each do |config|
    s = config.build_settings
    value = ->(key) { setting(app, config.name, key) }
    plist = s["INFOPLIST_FILE"]
    plist_gone = plist && !File.exist?(File.join(target.project.project_dir, plist))
    s.delete("INFOPLIST_FILE") if plist_gone
    s["GENERATE_INFOPLIST_FILE"] = "YES" unless s["INFOPLIST_FILE"]
    s["IPHONEOS_DEPLOYMENT_TARGET"] = value["IPHONEOS_DEPLOYMENT_TARGET"]
    s["SWIFT_VERSION"] = value["SWIFT_VERSION"] || "5.0"
    s["TARGETED_DEVICE_FAMILY"] = value["TARGETED_DEVICE_FAMILY"] || "1,2"
    s["PRODUCT_NAME"] = "$(TARGET_NAME)"
    s["PRODUCT_BUNDLE_IDENTIFIER"] ||= "#{value["PRODUCT_BUNDLE_IDENTIFIER"]}.#{target.name}"
    s["CODE_SIGN_STYLE"] = "Automatic"
    if kind == UI
      s["TEST_TARGET_NAME"] = app.name
      next
    end
    product = product_name(app, config.name)
    s["TEST_HOST"] ||= "$(BUILT_PRODUCTS_DIR)/#{product}.app/#{product}"
    s["BUNDLE_LOADER"] ||= "$(TEST_HOST)"
    share_pod_search_paths(config, app)
  end
end

# `@testable import App` also loads the modules the app imports. The app's Pods settings say where
# those are. The app already links them, so the test bundle must not.
def share_pod_search_paths(config, app)
  pods = app.build_configurations.find { |c| c.name == config.name }&.base_configuration_reference
  return unless pods && pods.path.to_s.include?("Pods-")
  return if config.base_configuration_reference && config.base_configuration_reference != pods
  config.base_configuration_reference = pods
  config.build_settings["OTHER_LDFLAGS"] = ""
end

# Files in a test target that sit outside its folder and belong to the app, or are gone from the disk:
# what a target with no tests of its own is left with. Returns the names it took out.
def drop_stray_sources(target, app, folder)
  app_files = app.source_build_phase.files_references.compact
  strays = target.source_build_phase.files.select do |file|
    ref = file.file_ref
    ref.nil? || !File.exist?(ref.real_path.to_s) ||
      (app_files.include?(ref) && !ref.real_path.to_s.start_with?(File.join(target.project.project_dir, folder, "")))
  end
  strays.map(&:display_name).tap { strays.each(&:remove_from_project) }
end

def test_file?(path)
  File.file?(path) && File.binread(path).match?(TEST_IMPORT)
end

# A target has tests when a file that imports a test framework is one it lists, wherever that file
# sits; is in a folder it syncs; or is in its own folder and not listed yet. A helper file alone is
# no test.
def tests?(project, target, app)
  app_files = app.source_build_phase.files_references.compact
  listed = (target.source_build_phase.files_references.compact - app_files).map { |f| f.real_path.to_s }
  synced = synced_groups(target).flat_map { |g| source_files(project, g.path) }
  (listed + synced + source_files(project, target.name)).any? { |path| test_file?(path) }
end

# Returns the names of the files a target lists that are gone from the disk, and stops listing them.
def drop_missing_sources(target)
  gone = target.source_build_phase.files.select { |f| f.file_ref.nil? || !File.exist?(f.file_ref.real_path.to_s) }
  gone.map(&:display_name).tap do
    gone.each do |file|
      ref = file.file_ref
      file.remove_from_project
      ref&.remove_from_project
    end
  end
end

# new_target links Foundation by an SDK path that goes out of date, and Swift links it by itself.
# Take out that link, and the reference and group only when this call added them.
def create_target(project, app, kind)
  before = project.frameworks_group.recursive_children.to_a
  target = project.new_target(
    kind[:type], "#{app.name}#{kind[:suffix]}", :ios, setting(app, "Debug", "IPHONEOS_DEPLOYMENT_TARGET"), nil, :swift
  )
  target.frameworks_build_phase.files.to_a.each(&:remove_from_project)
  (project.frameworks_group.recursive_children.to_a - before).reverse_each(&:remove_from_project)
  target
end

# A target with tests already works the way its team set it up, with or without the app, and may
# compile app files on purpose. Its settings stay. An old format lists each file, so there the list
# follows the folder: new test files join it, and deleted ones leave it.
def keep_target(project, target)
  before = target.pretty_print
  removed = []
  if project.object_version.to_i < SYNCED_FOLDERS_FORMAT
    removed = drop_missing_sources(target)
    attach_folder(project, target, target.name) if Dir.exist?(File.join(project.project_dir, target.name))
  end
  state = target.pretty_print == before ? "unchanged" : "repaired"
  { name: target.name, folder: target.name, state: state, removedSources: removed, kept: true }
end

def ensure_target(project, app, kind)
  found = find_test_target(project, app, kind)
  return keep_target(project, found) if found && tests?(project, found, app)
  target = found || create_target(project, app, kind)
  before = found && target.pretty_print
  target.add_dependency(app) unless target.dependencies.any? { |d| d.target == app }
  folder = target.name
  Dir.mkdir(File.join(project.project_dir, folder)) unless Dir.exist?(File.join(project.project_dir, folder))
  removed = found ? drop_stray_sources(target, app, folder) : []
  attach_folder(project, target, folder)
  configure(target, app, kind)
  state = if !found then "created" elsif target.pretty_print == before then "unchanged" else "repaired" end
  { name: target.name, folder: folder, state: state, removedSources: removed, kept: false }
end

# Returns whether the scheme changed. A test action with arguments of its own stops using the run action's.
def add_launch_args(test_action, launch_args)
  arguments = test_action.command_line_arguments
  missing = launch_args - arguments.all_arguments.map(&:argument)
  return false if missing.empty?
  missing.each { |arg| arguments.assign_argument(argument: arg, enabled: true) }
  test_action.command_line_arguments = arguments
  test_action.should_use_launch_scheme_args_env = false
  true
end

# The test targets that some shared scheme of the project already runs.
def targets_in_schemes(project)
  Dir[(Xcodeproj::XCScheme.shared_data_dir(project.path) + "*.xcscheme").to_s].flat_map do |file|
    Xcodeproj::XCScheme.new(file).test_action.testables.flat_map { |t| t.buildable_references.map(&:target_name) }
  end
end

def ensure_in_scheme(project, app, scheme_name, names, launch_args)
  path = Xcodeproj::XCScheme.shared_data_dir(project.path) + "#{scheme_name}.xcscheme"
  scheme = path.exist? ? Xcodeproj::XCScheme.new(path) : Xcodeproj::XCScheme.new.tap { |s| s.configure_with_targets(app, nil) }
  listed = scheme.test_action.testables.flat_map { |t| t.buildable_references.map(&:target_name) }
  missing = names - listed
  missing.each do |name|
    target = project.native_targets.find { |t| t.name == name }
    scheme.test_action.add_testable(Xcodeproj::XCScheme::TestAction::TestableReference.new(target, project))
  end
  added = add_launch_args(scheme.test_action, launch_args)
  scheme.save_as(project.path, scheme_name, true) if missing.any? || added || !path.exist?
  path.to_s
end

def module_name(app)
  name = setting(app, "Debug", "PRODUCT_MODULE_NAME") || product_name(app, "Debug")
  # Xcode's own rule for $(PRODUCT_NAME:c99extidentifier).
  name.gsub(/[^A-Za-z0-9_]/, "_").sub(/\A(\d)/, "_")
end

options = parse_options(ARGV)
project = Xcodeproj::Project.open(options[:project])
app = project.native_targets.find { |t| t.name == options[:app] }
abort "no target named #{options[:app]}; targets: #{project.native_targets.map(&:name).join(", ")}" unless app

kinds = { "unit" => [UNIT], "ui" => [UI] }.fetch(options[:only], [UNIT, UI])
targets = kinds.map { |kind| ensure_target(project, app, kind) }
project.save
# A kept target runs from the scheme it already has; one that no scheme runs joins this one.
elsewhere = targets_in_schemes(project)
set_up = targets.reject { |t| t[:kept] && elsewhere.include?(t[:name]) }.map { |t| t[:name] }
scheme = ensure_in_scheme(project, app, options[:scheme] || app.name, set_up, options[:launch_args])

puts JSON.pretty_generate(
  targets: targets.map { |t| t.reject { |key, _| key == :kept } },
  scheme: scheme,
  module: module_name(app),
  syncedFolders: project.object_version.to_i >= SYNCED_FOLDERS_FORMAT,
)
