// The React Native side of PhoneModule.java. Only the Android adapter imports this module.
import { DeviceEventEmitter, NativeModules } from 'react-native';

interface PhoneModule {
  enroll(id: string, endpoint: string, pin: string, invite: string, secret: string): Promise<string>;
  forget(id: string): Promise<void>;
  request(
    id: string,
    seq: string,
    url: string,
    method: string,
    headers: Record<string, string>,
    body: string | null,
  ): Promise<{ status: number; headers: Record<string, string>; text?: string; body?: string }>;
  abort(seq: string): void;
  connect(id: string, seq: string, url: string): void;
  close(seq: string): void;
  send(seq: string, message: string): void;
}

export const phoneModule = NativeModules.PlcPhone as PhoneModule | undefined;
export function watchPhoneSocket(
  listener: (message: { seq: string; type: 'open' | 'message' | 'closed'; data: string }) => void,
) {
  return DeviceEventEmitter.addListener('plc.mobile.socket', listener);
}
