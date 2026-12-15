/** The ssh-agent discovery lives in the host bridge package (apps/host-bridge) so the bridge's ssh adapter can use it too; Control re-exports it. */
export * from '../../host-bridge/src/ssh-agent-socket.ts';
