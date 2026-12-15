#!/bin/sh
# Makes a small iOS app repo in DIR with known iPhone Duo problems. Usage: make-app.sh DIR
set -eu
DIR="$1"
mkdir -p "$DIR/App/Settings" "$DIR/App/Profile" "$DIR/App/Utils"
cat > "$DIR/App/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>UILaunchStoryboardName</key><string>LaunchScreen</string>
  <key>UIRequiresFullScreen</key><true/>
  <key>UIApplicationSceneManifest</key><dict><key>UISceneConfigurations</key><dict/></dict>
</dict></plist>
PLIST
cat > "$DIR/App/SceneDelegate.swift" <<'SWIFT'
import UIKit
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?
}
SWIFT
cat > "$DIR/App/Utils/Device.swift" <<'SWIFT'
import UIKit
func isPad() -> Bool {
    return UIDevice.current.userInterfaceIdiom == .pad
}
SWIFT
cat > "$DIR/App/Settings/SettingsViewController.swift" <<'SWIFT'
import UIKit
final class SettingsViewController: UIViewController {
    private let list = UITableView()
    private let detail = UIView()
    private var columnWidth: CGFloat = 0

    override func viewDidLoad() {
        super.viewDidLoad()
        columnWidth = UIScreen.main.bounds.width / 2
        detail.isHidden = !isPad()
        Analytics.log("settings_open", idiom: UIDevice.current.userInterfaceIdiom.rawValue)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        let inset = view.safeAreaInsets.left
        list.frame = CGRect(x: inset, y: 0, width: view.bounds.width - inset * 2, height: view.bounds.height)
    }
}
SWIFT
cat > "$DIR/App/Profile/ProfileViewController.swift" <<'SWIFT'
import UIKit
final class ProfileViewController: UIViewController {
    private let stack = UIStackView()

    override func viewDidLoad() {
        super.viewDidLoad()
        stack.axis = isPad() ? .horizontal : .vertical
    }
}
SWIFT
cd "$DIR"
git init -q
git add -A
git -c user.name=eval -c user.email=eval@example.com -c commit.gpgsign=false commit -qm "app"
