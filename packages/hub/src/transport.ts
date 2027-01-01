export interface TransportConnection {
  readonly id: string;
  readonly bufferedBytes: number;
  write(data: Uint8Array): boolean;
  close(): void;
  onData(listener: (chunk: Uint8Array) => void): void;
  onClose(listener: () => void): void;
  onDrain(listener: () => void): void;
}

export interface TransportServer {
  readonly pipeName: string;
  start(onConnection: (connection: TransportConnection) => void): Promise<void>;
  close(): Promise<void>;
}
