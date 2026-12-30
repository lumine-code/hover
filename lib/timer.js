// Each schedule supersedes the previous call.
module.exports = class Timer {
  constructor(handler, scheduler) {
    this.scheduler = scheduler;
    this.handler = handler;
    this.duration = 250;
    this.timeout = null;
  }

  schedule(...args) {
    this.scheduleAfter(this.duration, ...args);
  }

  scheduleAfter(delay, ...args) {
    this.unschedule();
    this.timeout = this.scheduler.setTimeout(() => {
      this.timeout = null;
      this.handler(...args);
    }, delay);
  }

  // Schedules only when nothing is pending. A deadline that every event pushed
  // back would never arrive while the mouse keeps moving, which is exactly
  // when the tooltip has to go.
  scheduleUnlessPending(...args) {
    if (this.timeout === null) this.schedule(...args);
  }

  unschedule() {
    if (this.timeout === null) return;
    this.scheduler.clearTimeout(this.timeout);
    this.timeout = null;
  }

  dispose() {
    this.unschedule();
  }
};
