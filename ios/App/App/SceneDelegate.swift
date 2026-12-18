import UIKit
import Capacitor

/// The scene start-up iOS requires of apps built with the iOS 27 SDK (Nov 2026).
///
/// THE BUG THIS FIXES. Padelier still used the app-delegate start-up from
/// Capacitor's original template: no scene manifest, the window owned by
/// AppDelegate. Apple announced at WWDC 2025 that, from the release after
/// iOS 26, an app built with the latest SDK that hasn't adopted scenes won't
/// launch. 1.3 was built with Xcode 26.5 and opened fine; 1.4 was the first
/// build from Xcode 27.2 and closed the moment anyone tapped it.
///
/// Info.plist now declares one scene that loads Main.storyboard, exactly as
/// UIMainStoryboardFile did, so UIKit still makes the window and the
/// CAPBridgeViewController. What moved here is what iOS now delivers to the
/// scene instead of the app delegate: links that open the app (padelier://,
/// and Universal Links to padelier.id). They are handed to Capacitor's proxy
/// the same way AppDelegate did, so the App plugin's appUrlOpen still fires.
class SceneDelegate: UIResponder, UIWindowSceneDelegate {

    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard scene is UIWindowScene else { return }
        // Plugins written for the old start-up look for the app delegate's
        // window; give them the scene's.
        (UIApplication.shared.delegate as? AppDelegate)?.window = window

        // Opened from a link while the app wasn't running.
        if let url = connectionOptions.urlContexts.first?.url {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: url, options: [:])
        }
        if let activity = connectionOptions.userActivities.first {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: activity, restorationHandler: { _ in })
        }
    }

    // Opened from a padelier:// link while running.
    func scene(_ scene: UIScene, openURLContexts URLContexts: Set<UIOpenURLContext>) {
        for context in URLContexts {
            _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, open: context.url, options: [:])
        }
    }

    // Opened from a Universal Link (padelier.id/...) while running.
    func scene(_ scene: UIScene, continue userActivity: NSUserActivity) {
        _ = ApplicationDelegateProxy.shared.application(UIApplication.shared, continue: userActivity, restorationHandler: { _ in })
    }
}
