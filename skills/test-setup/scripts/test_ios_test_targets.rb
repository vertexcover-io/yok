# Run: ruby test_ios_test_targets.rb (needs the xcodeproj gem)
require "json"
require "minitest/autorun"
require "fileutils"
require "open3"
require "tmpdir"
require "xcodeproj"

SCRIPT = File.join(__dir__, "ios-test-targets.rb")

class IosTestTargetsTest < Minitest::Test
  def in_project(product_name: "$(TARGET_NAME)", format: 77)
    Dir.mktmpdir do |dir|
      path = File.join(File.realpath(dir), "Shop.xcodeproj")
      project = Xcodeproj::Project.new(path, false, format)
      app = project.new_target(:application, "Shop", :ios, "16.0", nil, :swift)
      source = File.join(File.dirname(path), "Cart.swift")
      File.write(source, "func total() -> Int { 0 }\n")
      app.add_file_references([project.main_group.new_file("Cart.swift")])
      app.build_configurations.each do |config|
        config.build_settings.merge!("PRODUCT_NAME" => product_name, "PRODUCT_BUNDLE_IDENTIFIER" => "com.example.shop")
      end
      yield project, app, path
    end
  end

  def run_script(path, *args)
    out, err, status = Open3.capture3("ruby", SCRIPT, "--project", path, "--app", "Shop", *args)
    assert status.success?, err
    JSON.parse(out)
  end

  def settings(path, target)
    Xcodeproj::Project.open(path).native_targets.find { |t| t.name == target }.build_configurations.first.build_settings
  end

  def files_of(path, target)
    Xcodeproj::Project.open(path).native_targets.find { |t| t.name == target }.source_build_phase.files.map(&:display_name)
  end

  def test_creates_both_targets_in_the_apps_scheme
    in_project do |project, _app, path|
      project.save
      report = run_script(path)
      assert_equal [%w[ShopTests created], %w[ShopUITests created]], report["targets"].map { |t| t.values_at("name", "state") }
      assert_equal "$(BUILT_PRODUCTS_DIR)/Shop.app/Shop", settings(path, "ShopTests")["TEST_HOST"]
      assert_equal "Shop", settings(path, "ShopUITests")["TEST_TARGET_NAME"]
      assert_equal "16.0", settings(path, "ShopTests")["IPHONEOS_DEPLOYMENT_TARGET"]
      scheme = Xcodeproj::XCScheme.new(report["scheme"])
      assert_equal %w[ShopTests ShopUITests], scheme.test_action.testables.map { |t| t.buildable_references.first.target_name }
    end
  end

  def test_a_second_run_changes_nothing
    in_project do |project, _app, path|
      project.save
      scheme = run_script(path, "--launch-arg=-TestMode")["scheme"]
      before = [File.read(File.join(path, "project.pbxproj")), File.read(scheme)]
      again = run_script(path, "--launch-arg=-TestMode")
      assert_equal %w[unchanged unchanged], again["targets"].map { |t| t["state"] }
      assert_equal before, [File.read(File.join(path, "project.pbxproj")), File.read(scheme)]
    end
  end

  def test_the_app_keeps_the_frameworks_it_links
    in_project do |project, app, path|
      linked = ->(target) { target.frameworks_build_phase.files.map { |f| f.file_ref&.path } }
      before = linked.call(app)
      project.save
      run_script(path)
      assert_equal before, linked.call(Xcodeproj::Project.open(path).native_targets.find { |t| t.name == "Shop" })
    end
  end

  def test_the_launch_argument_reaches_the_test_run
    in_project do |project, _app, path|
      project.save
      action = Xcodeproj::XCScheme.new(run_script(path, "--launch-arg=-TestMode")["scheme"]).test_action
      assert_equal ["-TestMode"], action.command_line_arguments.all_arguments.map(&:argument)
      refute action.should_use_launch_scheme_args_env?
    end
  end

  def test_the_module_name_follows_a_product_name_swift_cannot_import
    in_project(product_name: "1 Shop") do |project, _app, path|
      project.save
      assert_equal "__Shop", run_script(path)["module"]
    end
  end

  def test_repairs_a_dead_target_and_drops_its_app_files
    in_project do |project, app, path|
      dead = project.new_target(:unit_test_bundle, "ShopTests", :ios, "14.0", nil, :swift)
      dead.add_dependency(app)
      dead.add_file_references([app.source_build_phase.files_references.first])
      dead.build_configurations.each { |c| c.build_settings["INFOPLIST_FILE"] = "ShopTests/Info.plist" }
      project.save
      target = run_script(path, "--only", "unit")["targets"].first
      assert_equal ["repaired", ["Cart.swift"]], target.values_at("state", "removedSources")
      assert_empty files_of(path, "ShopTests")
      assert_equal ["Cart.swift"], files_of(path, "Shop")
      assert_nil settings(path, "ShopTests")["INFOPLIST_FILE"]
    end
  end

  def test_a_target_with_tests_keeps_the_app_files_it_compiles
    in_project do |project, app, path|
      live = project.new_target(:unit_test_bundle, "ShopTests", :ios, "16.0", nil, :swift)
      live.add_file_references([app.source_build_phase.files_references.first])
      project.save
      Dir.mkdir(File.join(File.dirname(path), "ShopTests"))
      File.write(File.join(File.dirname(path), "ShopTests", "CartTests.swift"), "import XCTest\n")
      run_script(path, "--only", "unit")
      assert_includes files_of(path, "ShopTests"), "Cart.swift"
    end
  end

  def test_a_working_target_that_runs_without_the_app_stays_as_it_is
    in_project do |project, app, path|
      live = project.new_target(:unit_test_bundle, "ShopTests", :ios, "15.0", nil, :swift)
      live.add_file_references([app.source_build_phase.files_references.first])
      project.save
      Dir.mkdir(File.join(File.dirname(path), "ShopTests"))
      File.write(File.join(File.dirname(path), "ShopTests", "CartTests.swift"), "import XCTest\n")
      before = File.read(File.join(path, "project.pbxproj"))
      assert_equal "unchanged", run_script(path, "--only", "unit")["targets"].first["state"]
      assert_nil settings(path, "ShopTests")["TEST_HOST"]
      assert_equal before, File.read(File.join(path, "project.pbxproj"))
    end
  end

  def test_tests_written_in_objective_c_count_as_tests
    in_project do |project, app, path|
      live = project.new_target(:unit_test_bundle, "ShopTests", :ios, "16.0", nil, :objc)
      live.add_file_references([app.source_build_phase.files_references.first])
      project.save
      Dir.mkdir(File.join(File.dirname(path), "ShopTests"))
      File.write(File.join(File.dirname(path), "ShopTests", "CartTests.m"), "#import <XCTest/XCTest.h>\n")
      run_script(path, "--only", "unit")
      assert_includes files_of(path, "ShopTests"), "Cart.swift"
    end
  end

  def test_a_target_whose_tests_sit_in_another_folder_stays_as_it_is
    in_project do |project, app, path|
      live = project.new_target(:unit_test_bundle, "ShopTests", :ios, "15.0", nil, :swift)
      Dir.mkdir(File.join(File.dirname(path), "Tests"))
      File.write(File.join(File.dirname(path), "Tests", "CartSpec.swift"), "import Quick\n")
      live.add_file_references([app.source_build_phase.files_references.first, project.main_group.new_file("Tests/CartSpec.swift")])
      project.save
      before = File.read(File.join(path, "project.pbxproj"))
      assert_equal "unchanged", run_script(path, "--only", "unit")["targets"].first["state"]
      assert_equal before, File.read(File.join(path, "project.pbxproj"))
    end
  end

  def test_an_old_format_lists_a_test_file_in_a_subfolder_once
    in_project(format: 54) do |project, _app, path|
      project.save
      nested = File.join(File.dirname(path), "ShopTests", "Cart")
      FileUtils.mkdir_p(nested)
      File.write(File.join(nested, "CartTests.swift"), "import XCTest\n")
      run_script(path, "--only", "unit")
      listed = -> { Xcodeproj::Project.open(path).native_targets.find { |t| t.name == "ShopTests" }.source_build_phase.files_references.map { |f| f.real_path.to_s } }
      assert_equal [File.join(nested, "CartTests.swift")], listed.call
      assert_equal "unchanged", run_script(path, "--only", "unit")["targets"].first["state"]
      assert_equal [File.join(nested, "CartTests.swift")], listed.call
    end
  end

  def test_an_old_format_forgets_a_test_file_that_was_deleted
    in_project(format: 54) do |project, _app, path|
      project.save
      folder = File.join(File.dirname(path), "ShopTests")
      Dir.mkdir(folder)
      File.write(File.join(folder, "CartTests.swift"), "import XCTest\n")
      run_script(path, "--only", "unit")
      File.write(File.join(folder, "SecondTests.swift"), "import XCTest\n")
      run_script(path, "--only", "unit")
      assert_equal %w[CartTests.swift SecondTests.swift], files_of(path, "ShopTests").sort
      File.delete(File.join(folder, "SecondTests.swift"))
      target = run_script(path, "--only", "unit")["targets"].first
      assert_equal ["SecondTests.swift"], target["removedSources"]
      assert_equal ["CartTests.swift"], files_of(path, "ShopTests")
    end
  end

  def test_a_target_that_lists_only_a_helper_file_is_repaired
    in_project do |project, _app, path|
      dead = project.new_target(:unit_test_bundle, "ShopTests", :ios, "15.0", nil, :swift)
      File.write(File.join(File.dirname(path), "TestSupport.swift"), "import Foundation\n")
      dead.add_file_references([project.main_group.new_file("TestSupport.swift")])
      project.save
      assert_equal "repaired", run_script(path, "--only", "unit")["targets"].first["state"]
      assert_equal "$(BUILT_PRODUCTS_DIR)/Shop.app/Shop", settings(path, "ShopTests")["TEST_HOST"]
      assert_equal ["TestSupport.swift"], files_of(path, "ShopTests")
    end
  end

  def scheme_tests(path, name)
    Xcodeproj::XCScheme.new(File.join(path, "xcshareddata", "xcschemes", "#{name}.xcscheme"))
                       .test_action.testables.map { |t| t.buildable_references.first.target_name }
  end

  def with_working_target
    in_project do |project, app, path|
      live = project.new_target(:unit_test_bundle, "ShopTests", :ios, "15.0", nil, :swift)
      Dir.mkdir(File.join(File.dirname(path), "ShopTests"))
      File.write(File.join(File.dirname(path), "ShopTests", "CartTests.swift"), "import XCTest\n")
      project.save
      yield project, app, path, live
    end
  end

  def test_a_working_target_no_scheme_runs_joins_the_apps_scheme
    with_working_target do |_project, _app, path, _live|
      run_script(path, "--only", "unit")
      assert_equal ["ShopTests"], scheme_tests(path, "Shop")
    end
  end

  # A working ShopTests that its own shared scheme runs, beside an app scheme Shop with no testables.
  def with_target_in_its_own_scheme
    with_working_target do |_project, app, path, live|
      own = Xcodeproj::XCScheme.new
      own.add_test_target(live)
      own.save_as(path, "ShopTests", true)
      app_scheme = Xcodeproj::XCScheme.new
      app_scheme.configure_with_targets(app, nil)
      app_scheme.save_as(path, "Shop", true)
      yield path
    end
  end

  def test_sc1_a_working_target_with_a_scheme_of_its_own_joins_the_apps_too
    with_target_in_its_own_scheme do |path|
      report = run_script(path, "--only", "unit")
      assert_equal ["ShopTests"], scheme_tests(path, "Shop")
      assert_equal ["ShopTests"], scheme_tests(path, "ShopTests")
      refute report["targets"].first.key?("kept")
      files = %w[project.pbxproj xcshareddata/xcschemes/Shop.xcscheme xcshareddata/xcschemes/ShopTests.xcscheme].map { |f| File.join(path, f) }
      before = files.map { |f| File.read(f) }
      run_script(path, "--only", "unit")
      assert_equal before, files.map { |f| File.read(f) }
    end
  end

  def test_sc3_a_working_target_with_a_scheme_of_its_own_joins_the_scheme_the_caller_names
    with_target_in_its_own_scheme do |path|
      run_script(path, "--only", "unit", "--scheme", "ShopCI")
      assert_equal ["ShopTests"], scheme_tests(path, "ShopCI")
      assert_empty scheme_tests(path, "Shop")
    end
  end

  def test_an_old_project_format_lists_each_test_file
    in_project(format: 54) do |project, _app, path|
      project.save
      Dir.mkdir(File.join(File.dirname(path), "ShopTests"))
      File.write(File.join(File.dirname(path), "ShopTests", "CartTests.swift"), "import XCTest\n")
      refute run_script(path, "--only", "unit")["syncedFolders"]
      assert_equal ["CartTests.swift"], files_of(path, "ShopTests")
    end
  end
end
