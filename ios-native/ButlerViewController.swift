import UIKit
import Capacitor

class ButlerViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(DeviceControlPlugin())
    }
}
