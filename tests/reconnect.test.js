'use strict';

const { expect } = require('chai');
const sinon = require('sinon');
const { DisconnectReason } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const {
    calculateReconnectDelay,
    shouldReconnectOnError,
    cleanupSocket,
    scheduleReconnect,
    getReconnectAttempt,
    resetReconnectState
} = require('../watcher.js');

describe('Network Drop Reconnection Resilience', function () {
    let clock;

    beforeEach(function () {
        clock = sinon.useFakeTimers();
        resetReconnectState();
    });

    afterEach(function () {
        clock.restore();
        sinon.restore();
        resetReconnectState();
    });

    describe('calculateReconnectDelay()', function () {
        it('should calculate exponential backoff starting from base delay', function () {
            expect(calculateReconnectDelay(0, 2000, 30000)).to.equal(2000);
            expect(calculateReconnectDelay(1, 2000, 30000)).to.equal(4000);
            expect(calculateReconnectDelay(2, 2000, 30000)).to.equal(8000);
            expect(calculateReconnectDelay(3, 2000, 30000)).to.equal(16000);
            expect(calculateReconnectDelay(4, 2000, 30000)).to.equal(30000); // capped at maxDelay
        });

        it('should cap delay at maxDelay for large attempt numbers', function () {
            expect(calculateReconnectDelay(10, 2000, 30000)).to.equal(30000);
            expect(calculateReconnectDelay(100, 1000, 10000)).to.equal(10000);
        });

        it('should handle zero or negative attempt counts safely', function () {
            expect(calculateReconnectDelay(-1, 2000, 30000)).to.equal(2000);
            expect(calculateReconnectDelay(null, 2000, 30000)).to.equal(2000);
        });
    });

    describe('shouldReconnectOnError()', function () {
        it('should return false when disconnected due to logout (401)', function () {
            const logoutBoom = new Boom('Logged out', { statusCode: DisconnectReason.loggedOut });
            expect(shouldReconnectOnError(logoutBoom)).to.be.false;

            const logoutObj = { output: { statusCode: DisconnectReason.loggedOut } };
            expect(shouldReconnectOnError(logoutObj)).to.be.false;
        });

        it('should return true for network drops, timeouts, and temporary errors', function () {
            // DNS lookup failure
            const dnsError = new Error('getaddrinfo ENOTFOUND web.whatsapp.com');
            expect(shouldReconnectOnError(dnsError)).to.be.true;

            // Boom 408 Request Timeout
            const timeoutBoom = new Boom('Request Time-out', { statusCode: 408 });
            expect(shouldReconnectOnError(timeoutBoom)).to.be.true;

            // Boom 503 Service Unavailable
            const serviceBoom = new Boom('Service Unavailable', { statusCode: 503 });
            expect(shouldReconnectOnError(serviceBoom)).to.be.true;

            // Connection reset
            const resetError = new Error('read ECONNRESET');
            expect(shouldReconnectOnError(resetError)).to.be.true;

            // Undefined error
            expect(shouldReconnectOnError(undefined)).to.be.true;
            expect(shouldReconnectOnError(null)).to.be.true;
        });
    });

    describe('scheduleReconnect() and cleanupSocket()', function () {
        it('should increment reconnect attempt and schedule retry timer', function () {
            expect(getReconnectAttempt()).to.equal(0);

            scheduleReconnect('DNS lookup failure');
            expect(getReconnectAttempt()).to.equal(1);

            // Re-scheduling should advance attempt
            scheduleReconnect('Connection refused');
            expect(getReconnectAttempt()).to.equal(2);
        });

        it('should cleanly reset state via resetReconnectState', function () {
            scheduleReconnect('Network drop');
            expect(getReconnectAttempt()).to.equal(1);

            resetReconnectState();
            expect(getReconnectAttempt()).to.equal(0);
        });

        it('should execute cleanupSocket without throwing', function () {
            expect(() => cleanupSocket()).to.not.throw();
        });
    });
});
