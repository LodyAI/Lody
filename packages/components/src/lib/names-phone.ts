/** Whether a device's own label names a phone or tablet. The label is its word only: it
 * picks the wording and the first screen, never what the device may do. */
export const namesPhone = (deviceName: string): boolean =>
  /phone|\bi(pad)?os\b|android|\bmobile\b/i.test(deviceName);
