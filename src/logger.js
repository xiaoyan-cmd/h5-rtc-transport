export function createConsoleLogger(prefix = '[h5-rtc-transport]') {
  return {
    onEvent(event, details) { console.log(prefix, event, details); },
    onSwitch(route, details) { console.log(prefix, 'switched to', route, details); }
  };
}
