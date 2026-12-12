const appRoot = require('app-root-path');
const { normalizeOptions } = require(appRoot + '/lib/external/mail');

describe('external/mail', () => {
  describe('normalizeOptions', () => {
    describe('empty auth', () => {
      it('should remove an auth object that only contains an empty user and pass', () => {
        const result = normalizeOptions({
          foo: 'bar',
          transportOpts: {
            baz: 'qux',
            auth: { user: '', pass: '' }
          }
        });
        result.should.eql({
          foo: 'bar',
          transportOpts: {
            baz: 'qux'
          }
        });
      });

      [
        // Non-empty user and/or pass
        { user: 'foo', pass: 'bar' },
        { user: 'foo', pass: '' },
        { user: '', pass: 'bar' },

        // undefined/null user and/or pass
        { user: '' },
        { pass: '' },
        { user: '', pass: null },
        { user: null, pass: '' },
        {},

        // Configuration other than user and pass
        { user: '', pass: '', foo: 'bar' },
        { foo: 'bar' },

        // Unexpected data type
        undefined,
        null,
        [],
        0,
      ].forEach((auth) => {
        it(`should not modify options if auth is: ${JSON.stringify(auth)}`, () => {
          const options = { transportOpts: { auth } };
          normalizeOptions(options).should.eql(options);
        });
      });

      it('should not modify options if there is no auth property', () => {
        const options = { transportOpts: { foo: 'bar' } };
        normalizeOptions(options).should.eql(options);
      });

      it('should not modify options if there are no transportOpts', () => {
        const options = { foo: 'bar' };
        normalizeOptions(options).should.eql(options);
      });
    });
  });
});
