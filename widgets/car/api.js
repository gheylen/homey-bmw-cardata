'use strict';

/** Reads what the app already holds; never asks BMW. */
module.exports = {
  async get({ homey, query }) {
    return homey.app.widgetData(query.device);
  },
};
