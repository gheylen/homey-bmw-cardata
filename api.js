'use strict';

/** The app's Web API, read by the status page (settings/index.html). */
module.exports = {
  async getStatus({ homey }) {
    return homey.app.statusReport();
  },
};
