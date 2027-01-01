const { readFileSync } = require('node:fs');
const appRoot = require('app-root-path');
const { testService, testServiceFullTrx } = require('../setup');
const testData = require('../../data/xml');
const config = require('config');
const { Form } = require('../../../lib/model/frames');
const should = require('should');
const { sql } = require('slonik');
const { QueryOptions } = require('../../../lib/util/db');
const { createConflict } = require('../../util/scenarios');
const { createDataset, createEntities } = require('../../util/entities');
const { omit, last } = require('ramda');
const xml2js = require('xml2js');
const { v4: uuid } = require('uuid');

const { exhaust } = require(appRoot + '/lib/worker/worker');
const Option = require(appRoot + '/lib/util/option');
const { md5sum } = require(appRoot + '/lib/util/crypto');

const testEntities = (test) => testService(async (service, container) => {
  const asAlice = await service.login('alice');

  await asAlice.post(`/v1/projects/1/datasets`)
    .send({ name: 'people' });

  const uuids = [
    '12345678-1234-4123-8234-123456789aaa',
    '12345678-1234-4123-8234-123456789abc'
  ];

  await Promise.all(uuids.map(_uuid =>
    asAlice.post('/v1/projects/1/datasets/people/entities')
      .send({
        uuid: _uuid,
        label: 'John Doe'
      })
      .expect(200)
  ));

  await test(service, container);
});

const setupDatasetsAndProperties = async (asAlice) => {
  // Create trees dataset with "region" and "species" and 5 trees
  // 3 north + oak trees
  // 2 south + pine trees
  await createDataset(asAlice, 1, 'trees', ['region', 'species']);
  await createEntities(asAlice, 3, 1, 'trees', [], { region: 'north', species: 'oak' }, 'North Oak Tree');
  await createEntities(asAlice, 2, 1, 'trees', [], { region: 'south', species: 'pine' }, 'South Pine Tree');

  // Create people dataset
  await createDataset(asAlice, 1, 'people', ['species']);
  await createEntities(asAlice, 1, 1, 'people', [], { species: 'oak' }, 'Oak Specialist');
  await createEntities(asAlice, 1, 1, 'people', [], { species: 'pine' }, 'Pine Specialist');

  // Publish a form that consumes trees and people datasets
  await asAlice.post('/v1/projects/1/forms')
    .send(testData.forms.consumeDatasets)
    .set('Content-Type', 'application/xml').expect(200);
  await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish').expect(200);

  // Set up actor properties region and expertise
  await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
  await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'expertise' }).expect(200);

  // Set up dataset filter on trees mapping region to region
  await asAlice.patch('/v1/projects/1/datasets/trees')
    .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
    .expect(200);

  // Create two app users and assign them to the form
  const { body: appUserA } = await asAlice.post('/v1/projects/1/app-users')
    .send({ displayName: 'Survey Worker A' }).expect(200);
  await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserA.id}`).expect(200);

  const { body: appUserB } = await asAlice.post('/v1/projects/1/app-users')
    .send({ displayName: 'Survey Worker B' }).expect(200);
  await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserB.id}`).expect(200);

  return { appUserA, appUserB };
};

describe('datasets and entities', () => {

  describe('creating datasets and properties via the API', () => {
    describe('projects/:id/datasets POST', () => {
      it('should reject if user cannot create datasets', testService(async (service) => {
        const asChelsea = await service.login('chelsea');

        await asChelsea.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(403);
      }));

      it('should reject if dataset name is not provided', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({})
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value undefined; This is not a valid dataset name.');
          });
      }));

      it('should reject if dataset name is null', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: null
          })
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value null; This is not a valid dataset name.');
          });
      }));

      it('should reject dataset name is invalid', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: '__not_allowed'
          })
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value __not_allowed; This is not a valid dataset name.');
          });
      }));

      it('should create a new dataset and return dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200)
          .then(({ body }) => {
            body.should.be.a.Dataset();
            body.name.should.equal('trees');
            body.properties.should.eql([]);
            body.approvalRequired.should.eql(false);
            body.ownerOnly.should.eql(false);
          });
      }));

      it('should allow properties to be set on new dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees',
            approvalRequired: true,
            ownerOnly: true
          })
          .expect(200)
          .then(({ body }) => {
            body.should.be.a.Dataset();
            body.name.should.equal('trees');
            body.properties.should.eql([]);
            body.approvalRequired.should.eql(true);
            body.ownerOnly.should.eql(true);
          });
      }));

      describe('dataset name conflicts via API', () => {
        it('should reject if creating a dataset that already exists', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'trees'
            })
            .expect(200);

          // Second time
          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'trees'
            })
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.3);
              body.message.should.equal('A resource already exists with name,projectId value(s) of trees,1.');
            });
        }));

        it('should reject if creating a dataset that has a similar name to an existing published dataset', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'trees'
            })
            .expect(200);

          // Second time
          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'TREES'
            })
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'trees' exists and you provided 'TREES'");
            });
        }));

        it('should allow creating a dataset that only exists as a draft', testService(async (service) => {
          const asAlice = await service.login('alice');

          // draft "people" dataset
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'people'
            })
            .expect(200);
        }));

        it('should allow creating a dataset that has a similar name to a draft dataset', testService(async (service) => {
          const asAlice = await service.login('alice');

          // draft "people" dataset
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'PEOPLE'
            })
            .expect(200);
        }));

        it('should not allow creating a dataset with same name as draft that conflicts with published dataset', testService(async (service) => {
          const asAlice = await service.login('alice');

          // draft "people" dataset
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // draft "PEOPLE" dataset
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          // publish "people"
          await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish');

          // try to create "PEOPLE" via API
          await asAlice.post('/v1/projects/1/datasets')
            .send({
              name: 'PEOPLE'
            })
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PEOPLE'");
            });
        }));
      });

      it('should add label-only entity to dataset, all via API', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789aaa',
            label: 'Willow',
            data: {}
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/trees/entities')
          .then(({ body }) => {
            body.length.should.equal(1);
          });

        const result = await asAlice.get('/v1/projects/1/datasets/trees/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(1);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789aaa,Willow,,5,Alice,0,,1\n'
        );
      }));

      it('should log an event in the audit log for creating a new dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asAlice.get('/v1/audits')
          .set('X-Extended-Metadata', 'true')
          .then(({ body: logs }) => {
            logs[0].action.should.equal('dataset.create');
            logs[0].actorId.should.equal(5);
            logs[0].actee.should.be.a.Dataset();
            logs[0].actee.name.should.equal('trees');
            logs[0].details.properties.should.eql([]);
          });
      }));
    });

    describe('projects/:id/datasets/:dataset/properties POST', () => {
      it('should reject user does not have dataset update access', testService(async (service) => {
        const asAlice = await service.login('alice');
        const asChelsea = await service.login('chelsea');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asChelsea.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'trees' })
          .expect(403);

      }));

      it('should add property to dataset and return success', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'height'
          })
          .expect(200)
          .then(({ body }) => {
            body.success.should.be.true();
          });
      }));

      it('should accept entities with properties after properties have been added', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/trees')
          .then(({ body }) => {
            body.properties.should.eql([]);
            body.sourceForms.should.eql([]);
          });

        await asAlice.post('/v1/projects/1/datasets/trees/entities')
          .send({
            label: 'redwood',
            data: { height: '120' }
          })
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('The entity is invalid. You specified the dataset property [height] which does not exist.');
          });

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'height'
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/trees')
          .then(({ body }) => {
            body.properties[0].name.should.equal('height');
            body.sourceForms.should.eql([]);
          });

        await asAlice.post('/v1/projects/1/datasets/trees/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789aaa',
            label: 'redwood',
            data: { height: '120' }
          })
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/datasets/trees/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(1);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,height,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789aaa,redwood,120,,5,Alice,0,,1\n'
        );
      }));

      it('should reject if property name is invalid', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'name'
          })
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value name; This is not a valid property name.');
          });
      }));

      it('should reject if property name is not provided', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({})
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value undefined; This is not a valid property name.');
          });
      }));

      it('should reject if property name is null', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: null
          })
          .expect(400)
          .then(({ body }) => {
            body.message.should.equal('Unexpected name value null; This is not a valid property name.');
          });
      }));

      it('should reject if creating a dataset property that already exists', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        // Create a property
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'height'
          })
          .expect(200);

        // Second time should fail
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'height'
          })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.3);
            body.message.should.startWith('A resource already exists with name,datasetId value(s) of height');
          });
      }));

      it('should reject if creating a dataset property that already exists but with different capitalization', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        // Create a property
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'height'
          })
          .expect(200);

        // Second time should fail
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'HEIGHT'
          })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.24);
            body.message.should.match(/A resource already exists with name 'height' and you provided 'HEIGHT' with different capitalization./);
          });
      }));

      it('should allow properties that conflict with draft form properties', testService(async (service) => {
        const asAlice = await service.login('alice');

        // set up dataset "people" first so it is already published
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // uses people dataset with first_name
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // should allow this to be published because existing "first_name" is a draft
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'FIRST_NAME' })
          .expect(200);

        // Direct conflict with previous name
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'FIRST_NAME' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.3);
            body.message.should.startWith('A resource already exists with name,datasetId value(s) of FIRST_NAME');
          });

        // Case mistmatch with published property but matching draft property
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'first_name' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.24);
            body.message.should.eql("A resource already exists with name 'FIRST_NAME' and you provided 'first_name' with different capitalization.");
          });

        // Case mistmatch with published property and draft property
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'FiRsT_NaMe' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.24);
            body.message.should.eql("A resource already exists with name 'FIRST_NAME' and you provided 'FiRsT_NaMe' with different capitalization.");
          });
      }));

      it('should allow properties that conflict with deleted properties but conflict with the current name if case differs', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'height' })
          .expect(200);

        // delete the property
        await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
          .expect(200);

        // remake with different case
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'HEIGHT' })
          .expect(200);

        // reject in different ways
        // 1. Exact match with current version
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'HEIGHT' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.3);
            body.message.should.startWith('A resource already exists with name,datasetId value(s) of HEIGHT');
          });

        // 2. Match deleted property
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'height' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.24);
            body.message.should.eql("A resource already exists with name 'HEIGHT' and you provided 'height' with different capitalization.");
          });

        // 3. Don't match case of any past properties
        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'hEiGhT' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.24);
            body.message.should.eql("A resource already exists with name 'HEIGHT' and you provided 'hEiGhT' with different capitalization.");
          });
      }));

      it('should log an event for creating a new dataset property', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({
            name: 'trees'
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({
            name: 'circumference'
          })
          .expect(200);

        await asAlice.get('/v1/audits')
          .set('X-Extended-Metadata', 'true')
          .then(({ body: logs }) => {
            logs[0].action.should.equal('dataset.update');
            logs[0].actorId.should.equal(5);
            logs[0].actee.should.be.a.Dataset();
            logs[0].actee.name.should.equal('trees');
            logs[0].details.properties.should.eql(['circumference']);
          });
      }));

      it('should allow property name from a deleted draft form be used', testService(async (service) => {
        const asAlice = await service.login('alice');

        // Create a draft dataset
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Delete the draft form
        await asAlice.delete('/v1/projects/1/forms/simpleEntity')
          .expect(200);

        // Create the dataset with the same name as the dataset in the deleted form
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Create a property with a name that wasn't originally in the dataset in the form
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'nickname' })
          .expect(200);

        // Create a property with a name that was in the dataset in the form
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'age' })
          .expect(200);

        // Re-creating an existing property should result in an error
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'age' })
          .expect(409)
          .then(({ body }) => {
            body.code.should.equal(409.3);
            body.message.should.startWith('A resource already exists with name,datasetId value(s) of age');
          });
      }));
    });
  });

  describe('listing and downloading datasets', () => {
    describe('projects/:id/datasets GET', () => {
      it('should reject if the user cannot list datasets', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => service.login('chelsea', (asChelsea) =>
              asChelsea.get('/v1/projects/1/datasets')
                .expect(403))))));

      it('should return the datasets of Default project', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() =>
              asAlice.get('/v1/projects/1/datasets')
                .expect(200)
                .then(({ body }) => {
                  body.length.should.equal(1);
                  body[0].should.be.a.Dataset();
                  body[0].should.containEql({ name: 'people', projectId: 1 });
                })))));

      it('should return the extended datasets of Default project', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].should.be.an.ExtendedDataset();
            body[0].should.containEql({ name: 'people', projectId: 1, entities: 1, conflicts: 0 });
          });
      }));

      it('should create entity properties from a form with a non-data root', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Same entity form as simpleEntity, but the root element is
        // named "visit" instead of "data" (e.g. set via the XLSForm
        // settings sheet). Publishing should still match the saveto
        // fields to the dataset, and a submission should create an
        // entity with those property values.
        const form = testData.forms.simpleEntity
          .replace('<data id=', '<visit id=')
          .replace('</data>', '</visit>')
          .replace(/\/data\//g, '/visit/');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(form)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.properties.map((p) => p.name).should.eql([ 'first_name', 'age' ]);
          });

        const instance = testData.instances.simpleEntity.one
          .replace('<data ', '<visit ')
          .replace('</data>', '</visit>');

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(instance)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        const { text } = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200);
        text.should.match(/__id,label,first_name,age,/);
        text.should.match(/Alice \(88\),Alice,88,/);
      }));

      it('should not return draft datasets', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity
                .replace(/simpleEntity/, 'simpleEntity2')
                .replace(/people/, 'student'))
              .expect(200)
              .then(() =>
                asAlice.get('/v1/projects/1/datasets')
                  .expect(200)
                  .then(({ body }) => {
                    body.length.should.equal(1);
                    body[0].should.be.a.Dataset();
                    body[0].name.should.equal('student');
                  }))))));
    });

    describe('projects/:id/datasets GET extended', () => {

      it('should return the 0 for entities', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].should.be.an.ExtendedDataset();
            body[0].should.containEql({
              name: 'people',
              entities: 0,
              lastEntity: null,
              conflicts: 0,
            });
          });
      }));

      it('should return the extended datasets of Default project', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc?force=true')
          .send({
            label: 'Alice - updated'
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].should.be.an.ExtendedDataset();
            body[0].should.containEql({ name: 'people', projectId: 1, entities: 1, conflicts: 0 });
            body[0].lastEntity.should.not.be.null();
          });
      }));

      it('should return the correct count and latest timestamp of entities', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc?force=true')
          .send({ data: { age: '99' } })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.updateEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // all properties changed
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await container.run(sql`UPDATE entities SET "createdAt" = '1999-1-1T00:00:00Z', "updatedAt" = '1999-1-1T00:00:00Z' WHERE TRUE`);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/two')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].should.be.an.ExtendedDataset();
            body[0].should.containEql({ name: 'people', entities: 2, conflicts: 1 });
            body[0].lastEntity.should.not.startWith('1999');
          });
      }));

      it('should exclude deleted entities', testService(async (service) => {
        const asAlice = await service.login('alice');
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789abc',
            label: 'Johnny Doe'
          })
          .expect(200);
        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].entities.should.equal(1);
            body[0].lastEntity.should.be.an.isoDate();
          });
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);
        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].entities.should.equal(0);
            should.not.exist(body[0].lastEntity);
          });
      }));

      it('should return the correct count for multiple dataset', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create Datasets
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity
            .replace(/simpleEntity/g, 'simpleEntity2')
            .replace(/people/g, 'trees'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Make submissions
        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity2/submissions')
          .send(testData.instances.simpleEntity.one
            .replace(/simpleEntity/g, 'simpleEntity2')
            .replace(/123456789abc/g, '123456789000') // we have uniqueness contrainst on UUID for the whole table
            .replace(/people/g, 'trees'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Approve submissions
        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/two')
          .send({ reviewState: 'approved' })
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity2/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.get('/v1/projects/1/datasets')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {
            body.map(({ createdAt, lastEntity, ...d }) => {
              createdAt.should.not.be.null();
              lastEntity.should.not.be.null();
              return d;
            }).reduce((a, v) => ({ ...a, [v.name]: v.entities }), {}).should.eql({
              people: 2, trees: 1
            });
          });
      }));
    });

    describe('projects/:id/datasets/:dataset.csv GET', () => {
      it('should reject if the user cannot access dataset', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => service.login('chelsea', (asChelsea) =>
              asChelsea.get('/v1/projects/1/datasets/people/entities.csv')
                .expect(403))))));

      it('should let the user download the dataset (even if 0 entity rows)', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/datasets/people/entities.csv')
              .expect(200)
              .then(({ text }) => {
                text.should.equal('__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n');
              })))));

      it('should return only published properties', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity
            .replace(/simpleEntity/g, 'simpleEntity2')
            .replace(/first_name/, 'full_name'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(({ text }) => {
            text.should.equal('__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n');
          });

      }));

      it('should reject if dataset does not exist', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/datasets/nonexistent/entities.csv')
              .expect(404)))));

      it('should reject if dataset is not published', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/datasets/people/entities.csv')
              .expect(404)))));

      it('should return csv file with data', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789aaa,Jane (30),Jane,30,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789abc,Alice (88),Alice,88,,5,Alice,0,,1\n'
        );

      }));

      it('should return csv file for dataset that have dot in its property name', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/age/g, 'the.age'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one.replace(/age/g, 'the.age'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(1);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,first_name,the.age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,Alice (88),Alice,88,,5,Alice,0,,1\n'
        );

      }));

      it('should stream csv of dataset with entities from multiple forms', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/draft/publish').expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/submissions')
          .send(testData.instances.multiPropertyEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/submissions')
          .send(testData.instances.multiPropertyEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity2/submissions')
          .send(testData.instances.multiPropertyEntity.one
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('uuid:12345678-1234-4123-8234-123456789aaa', 'uuid:12345678-1234-4123-8234-123456789ccc')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/multiPropertyEntity/submissions/one')
          .send({ reviewState: 'approved' });
        await asAlice.patch('/v1/projects/1/forms/multiPropertyEntity/submissions/two')
          .send({ reviewState: 'approved' });
        await asAlice.patch('/v1/projects/1/forms/multiPropertyEntity2/submissions/one')
          .send({ reviewState: 'approved' });

        await exhaust(container);

        const { text } = await asAlice.get('/v1/projects/1/datasets/foo/entities.csv');

        const withOutTs = text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g, '');
        withOutTs.should.be.eql(
          '__id,label,f_q1,e_q2,a_q3,c_q4,b_q1,d_q2,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789ccc,one,w,x,y,z,,,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789bbb,two,,,c,d,a,b,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789aaa,one,,,y,z,w,x,,5,Alice,0,,1\n'
        );
      }));

      it('should not return deleted entities', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Robert Doe',
            data: { first_name: 'Robert', age: '88' }
          })
          .expect(200);

        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111bbb');

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(r => r.text);

        result.should.not.match(/Robert Doe/);

      }));

      it('should return updated value correctly (entity updated via API)', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111aaa?force=true')
          .send({
            data: { first_name: 'Robert', age: '' },
            label: 'Robert Doe (expired)'
          })
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-111111111aaa,Robert Doe (expired),Robert,,,5,Alice,1,,2\n'
        );

      }));

      it('should return updated value correctly (entity updated via submission)', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789abc',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        // create form and submission to update entity
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.updateEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,Alicia (85),Alicia,85,,5,Alice,1,,2\n'
        );

      }));

      it('should filter the Entities', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await createConflict(asAlice, container);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv?$filter=__system/conflict eq \'hard\'')
          .expect(200)
          .then(r => {
            should.not.exist(r.get('ETag'));
            return r.text;
          });

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');
        withOutTs.should.be.eql(
          '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,Alicia (85),Alicia,85,,5,Alice,2,,3\n'
        );

      }));

      it('should search the Entities with $search parameter', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Jane Smith',
            data: { first_name: 'Jane', age: '25' }
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities.csv?$search=Johnny')
          .expect(200)
          .then(({ text }) => {
            text.should.match(/Johnny Doe/);
            text.should.not.match(/Jane Smith/);
          });
      }));

      it('should combine $filter and $search parameters', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Johnny Smith',
            data: { first_name: 'Johnny', age: '25' }
          })
          .expect(200);

        await container.run(sql`UPDATE entities SET "createdAt" = '2019-01-01T00:00:00Z' WHERE uuid = '12345678-1234-4123-8234-111111111aaa'`);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv?$filter=__system/createdAt gt 2020-01-01T00:00:00Z&$search=Johnny')
          .expect(200)
          .then(r => r.text);

        result.should.match(/Johnny Smith/);
        result.should.not.match(/Johnny Doe/);
      }));

      describe('ETag on entities.csv', () => {
        it('should return 304 content not changed if ETag matches', testService(async (service, container) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
            .send(testData.instances.simpleEntity.one)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await exhaust(container);

          const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .expect(200);

          const withOutTs = result.text.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g, '');
          withOutTs.should.be.eql(
            '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
            '12345678-1234-4123-8234-123456789abc,Alice (88),Alice,88,,5,Alice,0,,1\n'
          );

          const etag = result.get('ETag');

          await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .set('If-None-Match', etag)
            .expect(304);
        }));

        it('should return new ETag if entity data is modified', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/datasets/people/entities')
            .send({
              uuid: '12345678-1234-4123-8234-111111111aaa',
              label: 'Alice',
              data: { first_name: 'Alice' }
            })
            .expect(200);

          const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .expect(200);

          const withOutTs = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;
          result.text.replace(withOutTs, '').should.be.eql(
            '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
            '12345678-1234-4123-8234-111111111aaa,Alice,Alice,,,5,Alice,0,,1\n'
          );

          const etag = result.get('ETag');

          await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111aaa?force=true')
            .send({ data: { age: '33' } })
            .expect(200);

          const modifiedResult = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .set('If-None-Match', etag)
            .expect(200);

          modifiedResult.text.replace(withOutTs, '').should.be.eql(
            '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
            '12345678-1234-4123-8234-111111111aaa,Alice,Alice,33,,5,Alice,1,,2\n'
          );
        }));

        it('should return new ETag if entity deleted', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // bulk create several entities
          await asAlice.post('/v1/projects/1/datasets/people/entities')
            .set('User-Agent', 'central/tests')
            .send({
              source: {
                name: 'people.csv',
                size: 100,
              },
              entities: [
                {
                  uuid: '12345678-1234-4123-8234-111111111aaa',
                  label: 'Alice',
                  data: { first_name: 'Alice' }
                },
                {
                  uuid: '12345678-1234-4123-8234-111111111bbb',
                  label: 'Emily',
                  data: { first_name: 'Emily' }
                },
              ]
            });

          const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .expect(200);

          const withOutTs = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;
          result.text.replace(withOutTs, '').should.be.eql(
            '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
            '12345678-1234-4123-8234-111111111bbb,Emily,Emily,,,5,Alice,0,,1\n' +
            '12345678-1234-4123-8234-111111111aaa,Alice,Alice,,,5,Alice,0,,1\n'
          );

          const etag = result.get('ETag');

          await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111bbb');

          await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .set('If-None-Match', etag)
            .expect(200); // should not be 304

          const deletedResult = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
            .expect(200);

          deletedResult.text.replace(withOutTs, '').should.be.eql(
            '__id,label,first_name,age,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
            '12345678-1234-4123-8234-111111111aaa,Alice,Alice,,,5,Alice,0,,1\n'
          );
        }));
      });
    });


    describe('viewAs on entities.csv', () => {
      it('should return 404 if viewAs actor does not exist', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities.csv?viewAs=99999')
          .expect(404);
      }));

      it('should return 400 if viewAs is not a numeric ID', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities.csv?viewAs=notanumber')
          .expect(400)
          .then(({ body }) => {
            body.code.should.eql(400.11);
          });
      }));

      it('should return all entities if dataset has no access filter', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'entity 1' })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'entity 2' })
          .expect(200);

        const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'App User' }).expect(200);

        await asAlice.get(`/v1/projects/1/datasets/people/entities.csv?viewAs=${appUser.id}`)
          .expect(200)
          .then(({ text }) => {
            text.split('\n').length.should.eql(4); // header + 2 entities + trailing newline
          });
      }));

      it('should filter entities by ownerOnly for viewAs actor', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: true })
          .expect(200);

        const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'App User' }).expect(200);

        // Alice creates one entity
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'alice entity', data: { first_name: 'Alice' } })
          .expect(200);

        // App user creates one entity via submission
        await asAlice.post(`/v1/projects/1/forms/simpleEntity/assignments/app-user/${appUser.id}`)
          .expect(200);
        await service.post(`/v1/key/${appUser.token}/projects/1/forms/simpleEntity/submissions`)
          .send(testData.instances.simpleEntity.one
            .replace('<entities:label>Alice (88)</entities:label>', '<entities:label>App User Entity</entities:label>'))
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);

        await asAlice.get(`/v1/projects/1/datasets/people/entities.csv?viewAs=${appUser.id}`)
          .expect(200)
          .then(({ text }) => {
            text.split('\n').length.should.eql(3); // header + 1 entity + trailing newline
            text.should.containEql('App User Entity');
            text.should.not.containEql('alice entity');
          });
      }));

      it('should filter entities by property rules for viewAs actor', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'region' })
          .expect(200);

        await asAlice.post('/v1/projects/1/actor-properties')
          .send({ name: 'region' })
          .expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'north person', data: { region: 'north' } })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'south person', data: { region: 'south' } })
          .expect(200);

        const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'North Worker' }).expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        await asAlice.get(`/v1/projects/1/datasets/people/entities.csv?viewAs=${appUser.id}`)
          .expect(200)
          .then(({ text }) => {
            text.split('\n').length.should.eql(3); // header + 1 entity + trailing newline
            text.should.containEql('north person');
            text.should.not.containEql('south person');
          });
      }));

      it('should skip ETag caching when viewAs is present', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'App User' }).expect(200);

        const result = await asAlice.get(`/v1/projects/1/datasets/people/entities.csv?viewAs=${appUser.id}`)
          .expect(200);

        should.not.exist(result.get('ETag'));
      }));
    });

    describe('projects/:id/trash/datasets/:datasetId/entities.csv GET', () => {
      it('should reject if the user cannot access the deleted dataset', testEntities(async (service) => {
        const asAlice = await service.login('alice');
        await asAlice.delete('/v1/projects/1/datasets/people')
          .expect(200);
        const datasetId = await asAlice.get('/v1/projects/1/datasets?deleted=true')
          .then(({ body }) => body[0].id);

        const asChelsea = await service.login('chelsea');
        await asChelsea.get(`/v1/projects/1/trash/datasets/${datasetId}/entities.csv`)
          .expect(403);
      }));

      it('should reject if the dataset belongs to a different project', testEntities(async (service) => {
        const asAlice = await service.login('alice');

        const project2 = await asAlice.post('/v1/projects')
          .set('Content-Type', 'application/json')
          .send({ name: 'Additional Project' })
          .expect(200)
          .then(({ body }) => body);

        await asAlice.delete('/v1/projects/1/datasets/people')
          .expect(200);

        const datasetId = await asAlice.get('/v1/projects/1/datasets?deleted=true')
          .expect(200)
          .then(({ body }) => body[0].id);
        await asAlice.get(`/v1/projects/${project2.id}/trash/datasets/${datasetId}/entities.csv`)
          .expect(404);
      }));

      it('should reject if the dataset is not deleted', testEntities(async (service, container) => {
        const asAlice = await service.login('alice');
        const datasetId = await container.oneFirst(sql`select id from datasets where "name" = 'people'`);
        await asAlice.get(`/v1/projects/1/trash/datasets/${datasetId}/entities.csv`)
          .expect(404);
      }));

      it('should return csv export of deleted entity list', testEntities(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.delete('/v1/projects/1/datasets/people')
          .expect(200);

        const datasetId = await asAlice.get('/v1/projects/1/datasets?deleted=true')
          .then(({ body }) => body[0].id);

        const result = await asAlice.get(`/v1/projects/1/trash/datasets/${datasetId}/entities.csv`)
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');

        withOutTs.should.be.eql(
          '__id,label,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,John Doe,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789aaa,John Doe,,5,Alice,0,,1\n'
        );
      }));

      it('should only return entities present at time of list deletion', testEntities(async (service) => {
        const asAlice = await service.login('alice');

        // Add another entity
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Robert Doe'
          })
          .expect(200);

        // Soft-delete that new entity so it won't appear in later export
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111bbb')
          .expect(200);

        await asAlice.delete('/v1/projects/1/datasets/people')
          .expect(200);

        const datasetId = await asAlice.get('/v1/projects/1/datasets?deleted=true')
          .then(({ body }) => body[0].id);

        const result = await asAlice.get(`/v1/projects/1/trash/datasets/${datasetId}/entities.csv`)
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');

        withOutTs.should.be.eql(
          '__id,label,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,John Doe,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789aaa,John Doe,,5,Alice,0,,1\n'
        );
      }));

      it('should only return deleted list if new list of same name exists', testEntities(async (service) => {
        const asAlice = await service.login('alice');

        // Delete dataset
        await asAlice.delete('/v1/projects/1/datasets/people')
          .expect(200);

        // Create new dataset with same name as soft-deleted one
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Add entity to new dataset with same name as deleted
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Robert Doe'
          })
          .expect(200);

        const datasetId = await asAlice.get('/v1/projects/1/datasets?deleted=true')
          .then(({ body }) => body[0].id);

        const result = await asAlice.get(`/v1/projects/1/trash/datasets/${datasetId}/entities.csv`)
          .expect(200)
          .then(r => r.text);

        const isoRegex = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.\d{3}Z/g;

        result.match(isoRegex).should.have.length(2);

        const withOutTs = result.replace(isoRegex, '');

        withOutTs.should.be.eql(
          '__id,label,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n' +
          '12345678-1234-4123-8234-123456789abc,John Doe,,5,Alice,0,,1\n' +
          '12345678-1234-4123-8234-123456789aaa,John Doe,,5,Alice,0,,1\n'
        );
      }));

      // TODO: Add these tests once other functionality has been added
      //   should reject if dataset has been purged
      //   should return properties included at time of deletion or perhaps all properties
    });

    describe('projects/:id/datasets/:name GET', () => {

      it('should return the metadata of the dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        // Form that writes to `people` dataset with `the.age` property
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/age/g, 'the.age'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Another form that writes to `people` dataset with `address` property
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity
            .replace(/simpleEntity/, 'simpleEntity2')
            .replace(/age/g, 'address'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Form that consumes `people` dataset
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {

            const { createdAt, linkedForms, properties, sourceForms, lastUpdate, draftLinkedForms, draftSourceForms, ...ds } = body;

            ds.should.be.eql({
              name: 'people',
              projectId: 1,
              approvalRequired: false,
              ownerOnly: false,
              deletedAt: null
            });

            createdAt.should.not.be.null();

            lastUpdate.should.be.isoDate();

            linkedForms.should.be.eql([{ name: 'Consume Datasets: People & Trees', xmlFormId: 'consumeDatasets' }]);

            sourceForms.should.be.eql([
              { name: 'simpleEntity', xmlFormId: 'simpleEntity' },
              { name: 'simpleEntity2', xmlFormId: 'simpleEntity2' }]);

            properties.map(({ publishedAt, ...p }) => {
              publishedAt.should.be.isoDate();
              return p;
            }).should.be.eql([
              {
                name: 'first_name', odataName: 'first_name', forms: [
                  { name: 'simpleEntity', xmlFormId: 'simpleEntity' },
                  { name: 'simpleEntity2', xmlFormId: 'simpleEntity2' }
                ]
              },
              { name: 'the.age', odataName: 'the_age', forms: [{ name: 'simpleEntity', xmlFormId: 'simpleEntity' },] },
              { name: 'address', odataName: 'address', forms: [{ name: 'simpleEntity2', xmlFormId: 'simpleEntity2' },] }
            ]);

          });

      }));

      it('should return the extended metadata of the dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe'
          })
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111aaa?force=true')
          .send({
            label: 'Johnny Doe - updated'
          })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .set('X-Extended-Metadata', 'true')
          .expect(200)
          .then(({ body }) => {

            const { createdAt, properties, lastEntity, lastUpdate, ...ds } = body;

            ds.should.be.eql({
              name: 'people',
              projectId: 1,
              approvalRequired: false,
              ownerOnly: false,
              entities: 1,
              deletedAt: null,
              conflicts: 0,
              linkedForms: [],
              draftLinkedForms: [],
              sourceForms: [{ name: 'simpleEntity', xmlFormId: 'simpleEntity' }],
              draftSourceForms: []
            });

            lastEntity.should.be.recentIsoDate();
            lastUpdate.should.be.recentIsoDate();
            createdAt.should.be.recentIsoDate();

            properties.map(({ publishedAt, ...p }) => {
              publishedAt.should.be.isoDate();
              return p;
            }).should.be.eql([
              { name: 'first_name', odataName: 'first_name', forms: [{ name: 'simpleEntity', xmlFormId: 'simpleEntity' }] },
              { name: 'age', odataName: 'age', forms: [{ name: 'simpleEntity', xmlFormId: 'simpleEntity' },] }
            ]);

          });

      }));

      it('should reject if dataset is not published', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/datasets/people')
              .expect(404)))));

      it('should not return duplicate linkedForms', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish?version=2.0')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {

            const { linkedForms } = body;

            linkedForms.should.be.eql([{ name: 'Consume Datasets: People & Trees', xmlFormId: 'consumeDatasets' }]);
          });

      }));

      it('should not return a linked form that has been deleted', testService(async (service) => {
        const asAlice = await service.login('alice');
        // Create dataset with name 'people'
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Upload first form
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);
        // Upload second form
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets
            .replace('id="consumeDatasets"', 'id="consumeDatasets2"'))
          .set('Content-Type', 'application/xml')
          .expect(200);
        const { body: beforeDeletion } = await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200);
        beforeDeletion.linkedForms.map(form => form.xmlFormId).should.eql([
          'consumeDatasets',
          'consumeDatasets2'
        ]);
        // Delete second form
        await asAlice.delete('/v1/projects/1/forms/consumeDatasets2')
          .expect(200);
        const { body: afterDeletion } = await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200);
        afterDeletion.linkedForms.map(form => form.xmlFormId).should.eql([
          'consumeDatasets'
        ]);
      }));

      it('should return a form draft as a draftlinkedForm', testService(async (service) => {
        const asAlice = await service.login('alice');
        // Create draft form that consumes `people` dataset
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);
        // Attach static csv to draft form
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send('test,csv\n1,2')
          .set('Content-Type', 'text/csv')
          .expect(200);
        // Publish form with static csv attachment
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish')
          .expect(200);
        // Create dataset with name 'people'
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);
        // Create draft of form
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
          .expect(200);
        // Patch attachment to change from static CSV to dataset (note: form is still a draft)
        await asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send({ dataset: true })
          .expect(200);
        // Verify that attachment on published form is still pulling from static csv
        const { body: publishedAttachments } = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
          .expect(200);
        const publishedCSV = publishedAttachments.find(attachment =>
          attachment.name === 'people.csv');
        publishedCSV.should.containEql({
          blobExists: true,
          datasetExists: false
        });
        // Verify that attachment on draft is the dataset
        const { body: draftAttachments } = await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
          .expect(200);
        const draftCSV = draftAttachments.find(attachment =>
          attachment.name === 'people.csv');
        draftCSV.should.containEql({
          blobExists: false,
          datasetExists: true
        });

        const { body: dataset } = await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200);
        dataset.draftLinkedForms.should.be.eql([{ name: 'Consume Datasets: People & Trees', xmlFormId: 'consumeDatasets' }]);
        dataset.linkedForms.length.should.equal(0);
      }));

      it('should return properties of a dataset in order', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.eql([
                'b_q1',
                'd_q2',
                'a_q3',
                'c_q4'
              ]);
          });
      }));

      it('should return dataset properties from multiple forms in order', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.eql([
                'b_q1',
                'd_q2',
                'a_q3',
                'c_q4',
                'f_q1',
                'e_q2'
              ]);
          });
      }));

      it('should return dataset properties from multiple forms where later form publishes dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/draft/publish');

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.containDeep([
                'f_q1',
                'e_q2',
                'a_q3',
                'c_q4',
                'b_q1',
                'd_q2',
              ]);
          });
      }));

      it('should return dataset properties from multiple forms including updated form with updated schema', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/draft')
          .send(testData.forms.multiPropertyEntity
            .replace('orx:version="1.0"', 'orx:version="2.0"')
            .replace('b_q1', 'g_q1'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity/draft/publish').expect(200);

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.eql([
                'b_q1',
                'd_q2',
                'a_q3',
                'c_q4',
                'f_q1',
                'e_q2',
                'g_q1'
              ]);
          });
      }));

      it('should return dataset properties when purged draft form shares some properties', testService(async (service, { Forms }) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.delete('/v1/projects/1/forms/multiPropertyEntity')
          .expect(200);

        await Forms.purge(true);

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.eql([
                'f_q1',
                'e_q2',
                'a_q3',
                'c_q4'
              ]);
          });
      }));

      it('should return dataset properties when draft form (purged before second form publish) shares some properties', testService(async (service, { Forms }) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.delete('/v1/projects/1/forms/multiPropertyEntity')
          .expect(200);

        await Forms.purge(true);

        await asAlice.post('/v1/projects/1/forms/multiPropertyEntity2/draft/publish');

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            properties.map((p) => p.name)
              .should.be.eql([
                'f_q1',
                'e_q2',
                'a_q3',
                'c_q4'
              ]);
          });
      }));

      it.skip('should return ordered dataset properties including from deleted published form', testService(async (service, { Forms }) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.delete('/v1/projects/1/forms/multiPropertyEntity')
          .expect(200);

        await Forms.purge(true);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.multiPropertyEntity
            .replace('multiPropertyEntity', 'multiPropertyEntity2')
            .replace('b_q1', 'f_q1')
            .replace('d_q2', 'e_q2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/foo')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body;
            // Properties are coming out in this other order:
            // [ 'a_q3', 'c_q4', 'b_q1', 'd_q2', 'f_q1', 'e_q2' ]
            // It's not terrible but would rather all the props of the first form
            // show up first.
            properties.map((p) => p.name)
              .should.be.eql([
                'b_q1',
                'd_q2',
                'a_q3',
                'c_q4',
                'f_q1',
                'e_q2'
              ]);
          });
      }));

      // bug # 833
      it('should not return null in properties.forms when creation form is updated', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=v2.0')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.properties[0].name.should.be.eql('first_name');
            body.properties[0].forms.should.be.eql([
              {
                xmlFormId: 'simpleEntity',
                name: 'simpleEntity'
              }
            ]);

            body.properties[1].name.should.be.eql('age');
            body.properties[1].forms.should.be.eql([
              {
                xmlFormId: 'simpleEntity',
                name: 'simpleEntity'
              }
            ]);
          });
      }));


      // bug # 833
      it('should not return deleted form', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.delete('/v1/projects/1/forms/simpleEntity')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?ignoreWarnings=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=v2')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.properties[0].name.should.be.eql('first_name');
            body.properties[0].forms.should.be.eql([
              {
                xmlFormId: 'simpleEntity',
                name: 'simpleEntity'
              }
            ]);

            body.properties[1].name.should.be.eql('age');
            body.properties[1].forms.should.be.eql([
              {
                xmlFormId: 'simpleEntity',
                name: 'simpleEntity'
              }
            ]);
          });
      }));

      // bug central#464
      it('should return source form that does not set any property', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/entities:saveto.*/g, '/>'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.sourceForms.should.be.eql([{ name: 'simpleEntity', xmlFormId: 'simpleEntity' }]);
          });

      }));

      it('should return all source and linked Forms both draft and published', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.createUpdateMultipleEntities)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/createUpdateMultipleEntities/draft')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            // Published form should appear in both sourceForms and linkedForms
            body.sourceForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
            body.linkedForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);

            // Draft form should appear in both draftSourceForms and draftLinkedForms
            body.draftSourceForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
            body.draftLinkedForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
          });

        await asAlice.get('/v1/projects/1/datasets/trees')
          .expect(200)
          .then(({ body }) => {
            // Published form should appear in both sourceForms and linkedForms
            body.sourceForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
            body.linkedForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);

            // Draft form should appear in both draftSourceForms and draftLinkedForms
            body.draftSourceForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
            body.draftLinkedForms.should.be.eql([{ name: 'Create Update Multiple Entities (People and Trees)', xmlFormId: 'createUpdateMultipleEntities' }]);
          });
      }));
    });
  });

  describe('linking form attachments to datasets', () => {
    describe('projects/:id/forms/:formId/draft/attachment/:name PATCH', () => {
      it('should reject unless user can form.update', testService((service) =>
        service.login(['alice', 'chelsea'], (asAlice, asChelsea) =>
          Promise.all([
            asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200),
            asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200)
          ])
            .then(() => asChelsea.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(403)))));

      it('should reject if user can form.update but not entity.list', testService((service) =>
        service.login(['alice', 'chelsea'], (asAlice, asChelsea) =>
          Promise.all([
            asChelsea.get('/v1/users/current')
              .expect(200)
              .then(({ body }) => body.id),
            asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200),
            asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200)
          ])
            .then(([chelseaId]) => asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/manager/${chelseaId}`)
              .expect(200))
            .then(() => asChelsea.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(403)))));

      it('should link dataset to form using PATCH', testService(async (service) => {
        const asAlice = await service.login('alice');

        // Upload form with attachment people.csv
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Create dataset with name 'people'
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Patch attachment in first form to use dataset
        await asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send({ dataset: true })
          .expect(200)
          .then(({ body }) => {
            body.should.be.a.FormAttachment();
            omit(['updatedAt'], body).should.be.eql({
              name: 'people.csv',
              type: 'file',
              exists: true,
              blobExists: false,
              datasetExists: true
            });
          });

        // Publish form with dataset as attachment
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish?version=newversion')
          .expect(200);

        // Check that attachment is dataset
        await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
          .expect(200)
          .then(({ body }) => {
            const dsAttachment = body.find(attachment => attachment.name === 'people.csv');

            dsAttachment.should.be.a.FormAttachment();
            dsAttachment.name.should.equal('people.csv');
            dsAttachment.datasetExists.should.equal(true);
            dsAttachment.updatedAt.should.be.a.recentIsoDate();
          });
      }));

      it('should return dataset attachment in form manifest', testService(async (service) => {
        const asAlice = await service.login('alice');

        // Create dataset with name 'people'
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Upload form to consume dataset as attachment (named people.csv)
        // Dataset will get autolinked to attachment because name matches
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Fetch the etag on the dataset CSV, which should match the manifest md5
        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200);
        const etag = result.get('ETag');

        // Fetch the form manifest
        const manifest = await asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(({ text }) => text);

        const domain = config.get('default.env.domain');
        manifest.should.equal(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
    <mediaFile type="entityList">
      <filename>people.csv</filename>
      <hash>md5:${etag.replace(/"/g, '')}</hash>
      <downloadUrl>${domain}/v1/projects/1/forms/consumeDatasets/attachments/people.csv</downloadUrl>
      <integrityUrl>${domain}/v1/projects/1/datasets/people/integrity</integrityUrl>
    </mediaFile>
  </manifest>`);
      }));

      it('should override blob and link dataset', testService(async (service, { Forms, FormAttachments, Audits, Datasets }) => {
        const asAlice = await service.login('alice');

        // Upload draft form with attachment named 'people.csv'
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Create dataset with name 'people'
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        // Attach a normal csv to the form attachment
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send('test,csv\n1,2')
          .set('Content-Type', 'text/csv')
          .expect(200);

        // Check that attachment is currently a blob
        await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
          .expect(200)
          .then(({ body }) => {
            body[0].should.be.a.FormAttachment();
            body[0].name.should.equal('people.csv');
            body[0].exists.should.equal(true);
            body[0].datasetExists.should.equal(false);
            body[0].blobExists.should.equal(true);
            body[0].updatedAt.should.be.a.recentIsoDate();
          });

        // For bookkeeping later
        // Get blob id of original CSV file
        const form = await Forms.getByProjectAndXmlFormId(1, 'consumeDatasets', Form.DraftVersion).then((o) => o.get());
        const attachment = await FormAttachments.getByFormDefIdAndName(form.draftDefId, 'people.csv').then((o) => o.get());

        // Update attachment to link to dataset instead of csv file
        await asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send({ dataset: true });

        // Check that attachment is now a dataset
        await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
          .expect(200)
          .then(({ body }) => {
            body[0].should.be.a.FormAttachment();
            body[0].name.should.equal('people.csv');
            body[0].exists.should.equal(true);
            body[0].datasetExists.should.equal(true);
            body[0].blobExists.should.equal(false);
            body[0].updatedAt.should.be.a.recentIsoDate();
          });

        // Check bookkeeping
        const dataset = await Datasets.get(1, 'people').then((o) => o.get());
        const audit = await Audits.getLatestByAction('form.attachment.update').then((o) => o.get());
        audit.details.should.be.eql({
          formDefId: form.draftDefId,
          name: 'people.csv',
          oldBlobId: attachment.blobId,
          newBlobId: null,
          oldDatasetId: null,
          newDatasetId: dataset.id
        });

        // Fetch the etag on the dataset CSV, which should match the manifest md5
        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200);
        const etag = result.get('ETag');

        // Fetch the form manifest
        const manifest = await asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(({ text }) => text);

        const domain = config.get('default.env.domain');
        manifest.should.equal(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
    <mediaFile type="entityList">
      <filename>people.csv</filename>
      <hash>md5:${etag.replace(/"/g, '')}</hash>
      <downloadUrl>${domain}/v1/projects/1/forms/consumeDatasets/attachments/people.csv</downloadUrl>
      <integrityUrl>${domain}/v1/projects/1/datasets/people/integrity</integrityUrl>
    </mediaFile>
  </manifest>`);
      }));

      it('should allow an attachment to have a .CSV extension', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets.replace('people.csv', 'people.CSV'))
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.CSV')
              .send({ dataset: true })
              .expect(200)
              .then(({ body }) => {
                body.should.be.a.FormAttachment();
                body.datasetExists.should.be.true();
              })))));

      it('should link and unlink dataset on draft form and verify dataset is NOT auto-linked when published ', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: false })
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
              .expect(200)
              .then(({ body }) => {
                body[0].should.be.a.FormAttachment();
                body[0].name.should.equal('people.csv');
                body[0].datasetExists.should.equal(false);
                body[0].updatedAt.should.be.a.recentIsoDate();
              }))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
              .set('X-OpenRosa-Version', '1.0')
              .expect(200)
              .then(({ text }) => {
                text.should.equal(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
  </manifest>`);
              })))));

      it('should unlink dataset from the form by overwriting with static CSV and reflect unlinking in dataset metadata', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // make draft of form
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
          .expect(200);

        // unlink by overwriting csv
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send('test,csv\n1,2')
          .set('Content-Type', 'text/csv')
          .expect(200);

        // draft attachments should not be linked to datasets
        await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
          .then(({ body }) => {
            body.map(attachment => attachment.datasetExists).should.eql([false, false]);
          });

        // publish draft
        await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish?version=2')
          .expect(200);

        // attachments should still not reference any blobs
        await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
          .then(({ body }) => {
            body.map(attachment => attachment.datasetExists).should.eql([false, false]);
          });

        // check dataset
        await asAlice.get('/v1/projects/1/datasets/people')
          .then(({ body }) => {
            body.linkedForms.length.should.equal(0);
          });
      }));

      it('should return error if dataset is not found', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(404)))));

      // Here withAttachment form has an audio file without extension
      // hence dataset name is matching but because file type is audio
      // it should return problem
      it('should throw problem if datasetId is being set for non-data type', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.withAttachments.replace('goodtwo.mp3', 'goodtwo'))
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'goodtwo' })
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/withAttachments/draft/attachments/goodtwo')
              .send({ dataset: true })
              .expect(400)
              .then(({ body }) => {
                body.message.should.be.equal('Dataset can only be linked to attachments with "Data File" type.');
              })))));

      it('should return error if dataset is not published', testService(async (service) => {
        const asAlice = await service.login('alice');

        // Consumes "people.csv" and "trees.csv" which can be linked to datasets
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Dataset created by form is not published until form is published
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .send({ dataset: true })
          .expect(404);

      }));

    });

    describe('projects/:id/forms/:formId/draft/attachment/:name DELETE', () => {
      it('should link and unlink dataset from the form while form is a draft and not auto-link dataset on publish', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(200))
            .then(() => asAlice.delete('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
              .then(({ body }) => {
                const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
                dsAttachment.datasetExists.should.eql(false);
              }))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest') // just another way to check the dataset attachment
              .set('X-OpenRosa-Version', '1.0')
              .expect(200)
              .then(({ text }) => {
                text.should.equal(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
  </manifest>`);
              })))));

      it('should link and unlink dataset from the draft version of a published form', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(200))
            .then(() => asAlice.delete('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish?version=2')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
              .then(({ body }) => {
                const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
                dsAttachment.datasetExists.should.eql(false);
              }))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
              .set('X-OpenRosa-Version', '1.0')
              .expect(200)
              .then(({ text }) => {
                text.should.equal(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
  </manifest>`);
              })))));
    });

    describe('autolink dataset to attachments', () => {
      it('should link dataset to matching attachment on form draft upload', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
              .then(({ body }) => {
                const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
                dsAttachment.datasetExists.should.eql(true);
              })))));

      it('should not link dataset if previous version has blob', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send('test,csv\n1,2')
              .set('Content-Type', 'text/csv')
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
              .then(({ body }) => {
                const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
                dsAttachment.blobExists.should.eql(true);
                dsAttachment.datasetExists.should.eql(false);
              })))));

      it('should not re-link dataset if previous version had dataset unlinked', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: false })
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
              .send(testData.forms.consumeDatasets)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
              .then(({ body }) => {
                const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
                dsAttachment.datasetExists.should.eql(false);
              })))));

      // Verifying autolinking happens only for attachment with "file" type
      it('should not set datasetId of non-file type attachment', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.withAttachments.replace(/goodtwo.mp3/g, 'people'))
              .set('Content-Type', 'application/xml')
              .expect(200)
              .then(() => asAlice.get('/v1/projects/1/forms/withAttachments/draft/attachments')
                .then(({ body }) => {
                  const dsAttachment = body.find(attachment => attachment.name === 'people');
                  dsAttachment.exists.should.eql(false);
                  dsAttachment.blobExists.should.eql(false);
                  dsAttachment.datasetExists.should.eql(false);
                }))))));

      describe('autolink when publishing form that creates and consumes new dataset', () => {
        it('should autolink on upload new form and simultaneously publish', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.createUpdateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].datasetExists.should.be.true();
            });
        }));

        it('should autolink multiple datasets on upload new form and simultaneously publish', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.createUpdateMultipleEntities)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateMultipleEntities/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].datasetExists.should.be.true();

              body[1].should.be.a.FormAttachment();
              body[1].name.should.equal('trees.csv');
              body[1].datasetExists.should.be.true();
            });
        }));

        it('should not autolink a dataset called itemsets', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.createUpdateEntity
              .replace(/people/g, 'itemsets')
            )
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('itemsets.csv');
              body[0].datasetExists.should.be.false();
            });
        }));

        it('should autolink when first publishing a draft', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.createUpdateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // this will autolink because form publishing also publishes this dataset
          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.true();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.true();
            });
        }));

        it('should not autolink if attachment already filled in', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.createUpdateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/attachments/people.csv')
            .send('test,csv\n1,2')
            .set('Content-Type', 'text/csv')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.true();
              body[0].blobExists.should.be.true();
              body[0].datasetExists.should.be.false();
              body[0].updatedAt.should.not.be.null();
            });
        }));

        it('should not autolink if attachment isnt the dataset in question', testService(async (service) => {
          const asAlice = await service.login('alice');

          const differentDataset = `<?xml version="1.0"?>
          <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities">
            <h:head>
              <model entities:entities-version="2024.1.0">
                <instance>
                  <data id="readPeopleWriteStudents" orx:version="1.0">
                    <person/>
                    <name/>
                    <age/>
                    <hometown/>
                    <meta>
                      <entity dataset="students" id="" update="" baseVersion="" trunkVersion="" branchId="">
                        <label/>
                      </entity>
                    </meta>
                  </data>
                </instance>
                <instance id="people" src="jr://file-csv/people.csv"/>
                <bind nodeset="/data/name" type="string" entities:saveto="first_name"/>
                <bind nodeset="/data/age" type="int" entities:saveto="age"/>
              </model>
            </h:head>
          </h:html>`;

          await asAlice.post('/v1/projects/1/forms')
            .send(differentDataset)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/readPeopleWriteStudents/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/readPeopleWriteStudents/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.false();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.false();
            });
        }));

        it('should not autolink if dataset already published - it will have been attached on draft creation', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200);

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.createUpdateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/draft/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.true();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.true();
              body[0].should.not.have.property('updatedAt'); // linked to dataset when created, never updated
            });

          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.true();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.true();
              body[0].should.not.have.property('updatedAt'); // linked to dataset when created, never updated
            });
        }));

        it('should NOT autolink on form publish if dataset was already published', testService(async (service) => {
          const asAlice = await service.login('alice');

          // uploading form before dataset exists
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.createUpdateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // creating and publishing dataset via API
          await asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200);

          // because the form was uploaded before the dataset was created, this will be null
          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/draft/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.false();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.false();
            });

          // We DON'T autolink here because the form did not publish the dataset (it was
          // already published, though after the draft form was uploaded.)
          // If the user wanted this linked, they could have linked it in the UI
          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.csv');
              body[0].exists.should.be.false();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.false();
            });
        }));

        it('should not autolink if the update form doesnt consume dataset', testService(async (service) => {
          const asAlice = await service.login('alice');

          // this form creates a dataset to update but it's not propertly attached to the form
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.updateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/updateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/updateEntity/attachments')
            .then(({ body }) => {
              body.length.should.equal(0);
            });

          await asAlice.get('/v1/projects/1/datasets/people')
            .set('X-Extended-Metadata', 'true')
            .expect(200)
            .then(({ body }) => {
              body.linkedForms.length.should.equal(0);
            });
        }));

        it('should not autolink if form doesnt create dataset', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
            .then(({ body }) => {
              const dsAttachment = body.find(attachment => attachment.name === 'people.csv');
              dsAttachment.datasetExists.should.eql(false);
              dsAttachment.exists.should.be.false();
              dsAttachment.blobExists.should.be.false();
            });
        }));

        it('should not autolink on create/consume dataset if .csv extention doesnt match case', testService(async (service) => {
          // we probably want this to be case insensitive but that change will come later.
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.createUpdateEntity.replace('people.csv', 'people.CSV'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/createUpdateEntity/draft/publish')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/createUpdateEntity/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.CSV');
              body[0].exists.should.be.false();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.false();
            });
        }));

        it('should not autolink on draft consume-only form if .csv extention doesnt match case', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'people' })
            .expect(200);

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets.replace('people.csv', 'people.CSV'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments')
            .then(({ body }) => {
              body[0].should.be.a.FormAttachment();
              body[0].name.should.equal('people.CSV');
              body[0].exists.should.be.false();
              body[0].blobExists.should.be.false();
              body[0].datasetExists.should.be.false();
            });
        }));
      });
    });

    // these scenario will never happen by just using APIs, adding following tests for safety
    describe('check datasetId constraints', () => {
      it('should throw problem if blobId and datasetId are being set', testService((service, { Forms, FormAttachments, Datasets }) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send('test,csv\n1,2')
              .set('Content-Type', 'text/csv')
              .expect(200))
            .then(() => Promise.all([
              Forms.getByProjectAndXmlFormId(1, 'consumeDatasets', Form.DraftVersion).then((o) => o.get()),
              Datasets.get(1, 'people').then((o) => o.get())
            ]))
            .then(([form, dataset]) => FormAttachments.getByFormDefIdAndName(form.draftDefId, 'people.csv').then((o) => o.get())
              .then((attachment) => FormAttachments.update(form, attachment, 1, dataset.id)
                .catch(error => {
                  error.constraint.should.be.equal('check_blobId_or_datasetId_is_null');
                }))))));

      it('should throw problem if datasetId is being set for non-data type', testService((service, { Forms, FormAttachments, Datasets }) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.withAttachments)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200))
            .then(() => Promise.all([
              Forms.getByProjectAndXmlFormId(1, 'withAttachments', Form.DraftVersion).then((o) => o.get()),
              Datasets.get(1, 'people').then((o) => o.get())
            ]))
            .then(([form, dataset]) => FormAttachments.getByFormDefIdAndName(form.draftDefId, 'goodtwo.mp3').then((o) => o.get())
              .then((attachment) => FormAttachments.update(form, attachment, null, dataset.id)
                .catch(error => {
                  error.constraint.should.be.equal('check_datasetId_is_null_for_non_file');
                }))))));

      // cb#673
      it('should not throw problem for fast external itemsets when there is existing "itemsets" dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'itemsets' })
          .expect(200);

        global.xlsformForm = 'itemsets';

        await asAlice.post('/v1/projects/1/forms')
          .send(readFileSync(appRoot + '/test/data/simple.xlsx'))
          .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
          .set('X-XlsForm-FormId-Fallback', 'itemsets')
          .expect(200)
          .then(() => asAlice.get('/v1/projects/1/forms/itemsets/draft/attachments/itemsets.csv')
            .expect(200)
            .then(({ text }) => {
              text.should.equal('a,b,c\n1,2,3\n4,5,6');
            }));
      }));

      // cb#673
      it('should not throw problem for new version of "fast external itemsets" when there is existing "itemsets" dataset', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.itemsets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'itemsets' })
          .expect(200);

        // add external choice (fast external itemsets) to an existing form
        global.xlsformForm = 'itemsets';

        await asAlice.post('/v1/projects/1/forms/itemsets/draft')
          .send(readFileSync(appRoot + '/test/data/simple.xlsx'))
          .set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
          .set('X-XlsForm-FormId-Fallback', 'itemsets')
          .expect(200)
          .then(() => asAlice.get('/v1/projects/1/forms/itemsets/draft/attachments/itemsets.csv')
            .expect(200)
            .then(({ text }) => {
              text.should.equal('a,b,c\n1,2,3\n4,5,6');
            }));

      }));

    });

    describe('projects/:id/forms/:formId/attachments/:name (entities dataset)', () => {

      const createBothForms = async (asAlice) => {
        // Creates and publishes a "people" dataset that can be written to with submissions
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Creates a form that can read from the "people" dataset
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);
      };

      it('should return entities csv', testService((service, container) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.consumeDatasets)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
              .send(testData.instances.simpleEntity.one)
              .set('Content-Type', 'application/xml')
              .expect(200))
            .then(() => exhaust(container))
            .then(() => asAlice.patch('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
              .send({ dataset: true })
              .expect(200))
            .then(() => asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish')
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
              .expect(200)
              .then(({ headers, text }) => {
                headers['content-disposition'].should.equal('attachment; filename="people.csv"; filename*=UTF-8\'\'people.csv');
                headers['content-type'].should.equal('text/csv; charset=utf-8');
                text.should.equal('name,label,__version,first_name,age\n12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n');
              })))));

      it('should return entities csv for testing', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await createBothForms(asAlice);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        const token = await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft')
          .expect(200)
          .then(({ body }) => body.draftToken);

        await service.get(`/v1/test/${token}/projects/1/forms/consumeDatasets/draft/attachments/people.csv`)
          .expect(200)
          .then(({ text }) => { text.should.equal('name,label,__version,first_name,age\n12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n'); });

      }));

      it('should return data for columns that contain valid special characters', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity
            .replace(/age/g, 'the.age'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one
            .replace(/age/g, 'the.age'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft/attachments/people.csv')
          .expect(200)
          .then(({ text }) => {
            text.should.equal('name,label,__version,first_name,the.age\n' +
              '12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n');
          });

      }));

      it('should not return deleted entities', testService(async (service) => {
        const asAlice = await service.login('alice');

        await createBothForms(asAlice);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111bbb',
            label: 'Robert Doe',
            data: { first_name: 'Robert', age: '88' }
          })
          .expect(200);

        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111bbb');

        const result = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200)
          .then(r => r.text);

        result.should.not.match(/Robert Doe/);

      }));

      it('should return updated value correctly', testService(async (service) => {
        const asAlice = await service.login('alice');

        await createBothForms(asAlice);

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-111111111aaa?force=true')
          .send({
            data: { first_name: 'Robert', age: '' },
            label: 'Robert Doe (expired)'
          })
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200)
          .then(r => r.text);

        result.should.be.eql(
          'name,label,__version,first_name,age\n' +
          '12345678-1234-4123-8234-111111111aaa,Robert Doe (expired),2,Robert,\n'
        );

      }));

      it('should return md5 of last Entity timestamp in the manifest', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200);

        const etag = result.get('ETag');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(({ text }) => {
            const domain = config.get('default.env.domain');
            text.should.be.eql(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
    <mediaFile type="entityList">
      <filename>people.csv</filename>
      <hash>md5:${etag.replace(/"/g, '')}</hash>
      <downloadUrl>${domain}/v1/projects/1/forms/consumeDatasets/attachments/people.csv</downloadUrl>
      <integrityUrl>${domain}/v1/projects/1/datasets/people/integrity</integrityUrl>
    </mediaFile>
  </manifest>`);
          });

      }));

      it('should return approvalEntityList as the type attribute of mediaFile for datasets that require approval', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people', approvalRequired: true })
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200);

        const etag = result.get('ETag');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(({ text }) => {
            const domain = config.get('default.env.domain');
            text.should.be.eql(`<?xml version="1.0" encoding="UTF-8"?>
  <manifest xmlns="http://openrosa.org/xforms/xformsManifest">
    <mediaFile type="approvalEntityList">
      <filename>people.csv</filename>
      <hash>md5:${etag.replace(/"/g, '')}</hash>
      <downloadUrl>${domain}/v1/projects/1/forms/consumeDatasets/attachments/people.csv</downloadUrl>
      <integrityUrl>${domain}/v1/projects/1/datasets/people/integrity</integrityUrl>
    </mediaFile>
  </manifest>`);
          });

      }));

      it('should return 304 content not changed if ETag matches', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200);

        result.text.should.be.eql(
          'name,label,__version,first_name,age\n' +
          '12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n'
        );

        const etag = result.get('ETag');

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .set('If-None-Match', etag)
          .expect(304);

      }));

      it('should return ETag if content has changed', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200);

        result.text.should.be.eql(
          'name,label,__version,first_name,age\n' +
          '12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n'
        );

        const etag = result.get('ETag');

        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc?force=true')
          .send({ data: { age: '33' } })
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .set('If-None-Match', etag)
          .expect(200); // Not 304, content HAS been modified
      }));

      it('should return new ETag if content has been deleted', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);


        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200);

        result.text.should.be.eql(
          'name,label,__version,first_name,age\n' +
          '12345678-1234-4123-8234-123456789aaa,Jane (30),1,Jane,30\n' +
          '12345678-1234-4123-8234-123456789abc,Alice (88),1,Alice,88\n'
        );

        const etag = result.get('ETag');

        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .set('If-None-Match', etag)
          .expect(200); // Not 304, content HAS been modified
      }));

      it('should return new ETag if content has changed - draft token', testEntities(async (service) => {
        const asAlice = await service.login('alice');

        const draftToken = await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200)
          .then(({ body }) => body.draftToken);

        const etag = await service.get(`/v1/test/${draftToken}/projects/1/forms/consumeDatasets/draft/attachments/people.csv`)
          .expect(200)
          .then(result => result.get('ETag'));

        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-111111111aaa',
            label: 'Jane (22)'
          })
          .expect(200);

        await service.get(`/v1/test/${draftToken}/projects/1/forms/consumeDatasets/draft/attachments/people.csv`)
          .expect(200)
          .then(result => {
            const secondEtag = result.get('ETag');
            etag.should.not.be.undefined();
            secondEtag.should.not.be.undefined();
            secondEtag.should.not.be.equal(etag);
          });
      }));
    });
  });

  describe('dataset diffs', () => {
    describe('/projects/:id/forms/:formId/draft/dataset-diff GET', () => {

      it('should reject dataset-diff if the user cannot modify the form', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => service.login('chelsea', (asChelsea) =>
              asChelsea.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
                .expect(403))))));

      it('should reject if user can modify form but not list datasets on project', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => service.login('chelsea', (asChelsea) =>
              asChelsea.get('/v1/users/current')
                .expect(200)
                .then(({ body }) => body)))
            .then((chelsea) =>
              asAlice.post(`/v1/projects/1/forms/simpleEntity/assignments/manager/${chelsea.id}`)
                .expect(200))
            .then(() => service.login('chelsea', (asChelsea) =>
              asChelsea.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
                .expect(403))))));

      it('should return all properties of dataset', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([
                  {
                    name: 'people',
                    isNew: true,
                    properties: [
                      { name: 'first_name', isNew: true, inForm: true },
                      { name: 'age', isNew: true, inForm: true }
                    ]
                  }
                ]);
              })));
      }));

      it('should return all properties with isNew to be false', testService(async (service) => {
        // Upload a form and then create a new draft version
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity.replace(/simpleEntity/, 'simpleEntity2'))
              .expect(200)
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity2/draft/dataset-diff')
                .expect(200)
                .then(({ body }) => {
                  body.should.be.eql([
                    {
                      name: 'people',
                      isNew: false,
                      properties: [
                        { name: 'first_name', isNew: false, inForm: true },
                        { name: 'age', isNew: false, inForm: true }
                      ]
                    }
                  ]);
                }))));
      }));

      it('should return all properties with appropriate value of isNew', testService(async (service) => {
        // Upload a form and then create a new draft version
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity
                .replace(/simpleEntity/, 'simpleEntity2')
                .replace(/saveto="first_name"/, 'saveto="lastName"'))
              .expect(200)
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity2/draft/dataset-diff')
                .expect(200)
                .then(({ body }) => {
                  body.should.be.eql([{
                    name: 'people',
                    isNew: false,
                    properties: [
                      { name: 'first_name', isNew: false, inForm: false },
                      { name: 'lastName', isNew: true, inForm: true },
                      { name: 'age', isNew: false, inForm: true }
                    ]
                  }]);
                }))));
      }));

      it('should return properties in the same order they appear as questions in the form', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.multiPropertyEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/forms/multiPropertyEntity/draft/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([
                  {
                    name: 'foo',
                    isNew: true,
                    properties: [
                      { name: 'b_q1', isNew: true, inForm: true },
                      { name: 'd_q2', isNew: true, inForm: true },
                      { name: 'a_q3', isNew: true, inForm: true },
                      { name: 'c_q4', isNew: true, inForm: true }
                    ]
                  }
                ]);
              })));
      }));

      it('should return ordered properties including properties not in the form', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.multiPropertyEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms/multiPropertyEntity/draft')
              .send(testData.forms.multiPropertyEntity
                .replace('orx:version="1.0"', 'orx:version="2.0"') // update version
                .replace('entities:saveto="b_q1"', '') // remove q1 bind from form
                .replace('entities:saveto="a_q3"', 'entities:saveto="x_q3"')) // change q3 bind
              .expect(200))
            .then(() => asAlice.get('/v1/projects/1/forms/multiPropertyEntity/draft/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([
                  {
                    name: 'foo',
                    isNew: false,
                    properties: [
                      { name: 'b_q1', isNew: false, inForm: false },
                      { name: 'a_q3', isNew: false, inForm: false },
                      { name: 'd_q2', isNew: false, inForm: true },
                      { name: 'x_q3', isNew: true, inForm: true },
                      { name: 'c_q4', isNew: false, inForm: true }
                    ]
                  }
                ]);
              })));
      }));

      it('should return dataset name only if no property mapping is defined', testService(async (service) => {
        // Upload a form and then create a new draft version
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace(/entities:saveto="\w+"/g, ''))
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([{
                  name: 'people',
                  isNew: true,
                  properties: []
                }]);
              })));
      }));

      it('should return empty array if there is no dataset defined', testService(async (service) => {
        // Upload a form and then create a new draft version
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simple.replace(/simple/, 'simple2'))
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/forms/simple2/draft/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([]);
              })));
      }));

      it('should return only properties of the dataset of the requested project', testService(async (service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects')
              .set('Content-Type', 'application/json')
              .send({ name: 'Second Project' })
              .expect(200)
              .then(({ body }) =>
                asAlice.post(`/v1/projects/${body.id}/forms`)
                  .send(testData.forms.simpleEntity.replace(/age/g, 'email'))
                  .set('Content-Type', 'application/xml')
                  .expect(200))
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
                .expect(200)
                .then(({ body }) =>
                  body.should.be.eql([
                    {
                      name: 'people',
                      isNew: true,
                      properties: [
                        { name: 'first_name', isNew: true, inForm: true },
                        { name: 'age', isNew: true, inForm: true }
                      ]
                    }])))))));

      it('should return inForm false for removed property', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity)
          .expect(200);

        // Let's create a draft without age property in dataset
        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity
            .replace('entities:saveto="age"', ''))
          .expect(200);

        // Verify age.inForm should be false
        await asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
          .expect(200)
          .then(({ body }) => {
            body.should.be.eql([{
              name: 'people',
              isNew: false,
              properties: [
                { name: 'age', isNew: false, inForm: false },
                { name: 'first_name', isNew: false, inForm: true }
              ]
            }]);
          });
      }));

      it('should return empty array if managed encryption is enabled', testService(async (service) => {
        // Upload a form and then create a new draft version
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/key')
          .send({ passphrase: 'supersecret' })
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
          .expect(200)
          .then(({ body }) => {
            body.should.be.eql([]);
          });
      }));

      it('should return empty array if form is encrypted', testService(async (service) => {
        // Upload a form and then create a new draft version
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity.replace('</model>', '<submission base64RsaPublicKey="abc"/></model>'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/simpleEntity/draft/dataset-diff')
          .expect(200)
          .then(({ body }) => {
            body.should.be.eql([]);
          });
      }));
    });

    describe('/projects/:id/forms/:formId/dataset-diff GET', () => {
      it('should return all properties of dataset', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/dataset-diff')
              .expect(200)
              .then(({ body }) => {
                body.should.be.eql([
                  {
                    name: 'people',
                    properties: [
                      { name: 'first_name', inForm: true },
                      { name: 'age', inForm: true }
                    ]
                  }
                ]);
              })));
      }));

      it('should return all properties with appropriate value of inForm', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity
                .replace(/simpleEntity/, 'simpleEntity2')
                .replace(/saveto="first_name"/, 'saveto="last_name"'))
              .expect(200)
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity2/dataset-diff')
                .expect(200)
                .then(({ body }) => {
                  body.should.be.eql([{
                    name: 'people',
                    properties: [
                      { name: 'first_name', inForm: false },
                      { name: 'last_name', inForm: true },
                      { name: 'age', inForm: true }
                    ]
                  }]);
                }))));
      }));

      it('should not return unpublished properties', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity
                .replace(/simpleEntity/, 'simpleEntity2')
                .replace(/saveto="first_name"/, 'saveto="last_name"'))
              .expect(200)
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/dataset-diff')
                .expect(200)
                .then(({ body }) => {
                  body.should.be.eql([{
                    name: 'people',
                    properties: [
                      { name: 'first_name', inForm: true },
                      { name: 'age', inForm: true }
                    ]
                  }]);
                }))));
      }));

      it('should return dataset name only if there is no properties', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/entities:saveto[^/]+/g, ''))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/forms/simpleEntity/dataset-diff')
          .expect(200)
          .then(({ body }) => {
            body.should.be.eql([{
              name: 'people',
              properties: []
            }]);
          });

      }));

      it('should let the user download even if there are no properties', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/entities:saveto[^/]+/g, ''))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
          .expect(200)
          .then(({ text }) => {
            text.should.equal('__id,label,__createdAt,__creatorId,__creatorName,__updates,__updatedAt,__version\n');
          });
      }));

    });
  });

  describe('parsing datasets on form upload', () => {
    describe('parsing datasets at /projects/:id/forms POST', () => {

      describe('warnings about entities-version from before 2024.1.0', () => {
        it('should warn if the entities-version is 2022.1.0 (earlier than 2024.1.0)', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity2022)
            .set('Content-Type', 'application/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.16);
              body.details.warnings.workflowWarnings[0].should.be.eql({
                type: 'oldEntityVersion',
                details: { version: '2022.1.0' },
                reason: 'Entities specification version [2022.1.0] is not compatible with Offline Entities. Please use version 2024.1.0 or later.'
              });
            });

          await asAlice.post('/v1/projects/1/forms?ignoreWarnings=true')
            .send(testData.forms.simpleEntity2022)
            .set('Content-Type', 'application/xml')
            .expect(200);
        }));

        it('should warn if the entities-version is 2023.1.0 (earlier than 2024.1.0)', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.updateEntity2023)
            .set('Content-Type', 'application/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.16);
              body.details.warnings.workflowWarnings[0].should.be.eql({
                type: 'oldEntityVersion',
                details: { version: '2023.1.0' },
                reason: 'Entities specification version [2023.1.0] is not compatible with Offline Entities. Please use version 2024.1.0 or later.'
              });
            });

          await asAlice.post('/v1/projects/1/forms?ignoreWarnings=true')
            .send(testData.forms.updateEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);
        }));
      });

      it('should return a Problem if the entity xml has the wrong version', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace('2024.1.0', 'bad-version'))
            .set('Content-Type', 'text/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.equal(400.25);
              body.details.reason.should.equal('Entities specification version [bad-version] is not supported.');
            }))));

      it('should return a Problem if the entity xml is invalid (e.g. missing dataset name)', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace('dataset="people"', ''))
            .set('Content-Type', 'text/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.equal(400.25);
              body.details.reason.should.equal('Dataset name is missing.');
            }))));

      it('should return a Problem if the savetos reference invalid properties', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace('first_name', 'name'))
            .set('Content-Type', 'text/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.equal(400.25);
              body.details.reason.should.equal('Invalid entity property name.');
            }))));

      it('should return a Problem if the savetos reference invalid properties (extra whitespace)', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace('first_name', '  first_name  '))
            .set('Content-Type', 'text/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.equal(400.25);
              body.details.reason.should.equal('Invalid entity property name.');
            }))));

      it('should return the created form upon success', testService((service) =>
        service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(({ body }) => {
              body.should.be.a.Form();
              body.xmlFormId.should.equal('simpleEntity');

              return asAlice.get('/v1/projects/1/forms/simpleEntity/draft')
                .set('X-Extended-Metadata', 'true')
                .expect(200)
                .then(({ body: getBody }) => {
                  getBody.should.be.a.Form();
                  getBody.entityRelated.should.equal(true);
                });
            }))));

      it('should accept entity form and save dataset with no binds', testService((service) => {
        const xml = `<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities">
        <h:head>
          <h:title>nobinds</h:title>
          <model entities:entities-version='2024.1.0'>
            <instance>
              <data id="nobinds">
                <name/>
                <age/>
                <meta>
                  <entity dataset="something" id="" create="1">
                    <label/>
                  </entity>
                </meta>
              </data>
            </instance>
          </model>
        </h:head>
      </h:html>`;
        return service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(xml)
            .set('Content-Type', 'text/xml')
            .expect(200)
            .then(({ body }) => {
              body.should.be.a.Form();
              body.xmlFormId.should.equal('nobinds');
            }));
      }));

      it('should not let multiple fields to be mapped to a single property', testService(async (service) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace(/first_name/g, 'age'))
            .set('Content-Type', 'application/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.25);
              body.message.should.be.eql('The entity definition within the form is invalid. Multiple Form Fields cannot be saved to a single property.');
            }));
      }));

      it('should ignore a saveto incorrrectly placed on a bind on a structural field', testService(async (service) => {
        const alice = await service.login('alice');
        const xml = `<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities">
          <h:head>
            <model entities:entities-version='2024.1.0'>
              <instance>
                <data id="validate_structure">
                  <name/>
                  <age/>
                  <group>
                    <inner_field/>
                  </group>
                  <meta>
                    <entity dataset="things" id="" create="1">
                      <label/>
                    </entity>
                  </meta>
                </data>
              </instance>
              <bind nodeset="/data/name" type="string" entities:saveto="prop1"/>
              <bind nodeset="/data/group" entities:saveto="prop2"/>
              <bind nodeset="/data/group/inner_field" type="string" entities:saveto="prop3"/>
            </model>
          </h:head>
        </h:html>`;
        await alice.post('/v1/projects/1/forms')
          .send(xml)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await alice.get('/v1/projects/1/forms/validate_structure/draft/dataset-diff')
          .expect(200)
          .then(({ body }) => {
            const { properties } = body[0];
            properties.length.should.equal(2);
            properties[0].name.should.equal('prop1');
            properties[1].name.should.equal('prop3');
          });
        await alice.post('/v1/projects/1/forms/validate_structure/draft/publish')
          .expect(200);
        await alice.get('/v1/projects/1/datasets/things')
          .expect(200)
          .then(({ body }) => {
            body.name.should.be.eql('things');
            const { properties } = body;
            properties.length.should.equal(2);
            properties[0].name.should.equal('prop1');
            properties[1].name.should.equal('prop3');
          });
      }));

      it('should throw an error when a saveto is on a field inside a repeat group', testService(async (service) => {
        const form = `<?xml version="1.0"?>
        <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:ev="http://www.w3.org/2001/xml-events" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:odk="http://www.opendatakit.org/xforms" xmlns:orx="http://openrosa.org/xforms" xmlns:xsd="http://www.w3.org/2001/XMLSchema">
          <h:head>
            <h:title>Repeat Children Entities</h:title>
            <model entities:entities-version="2025.1.0" odk:xforms-version="1.0.0">
              <instance>
                <data id="repeat_entity" version="2">
                  <num_children/>
                  <child>
                    <child_name/>
                  </child>
                  <meta>
                    <instanceID/>
                    <instanceName/>
                    <entity create="1" dataset="children" id="">
                      <label/>
                    </entity>
                  </meta>
                </data>
              </instance>
              <bind entities:saveto="num_children" nodeset="/data/num_children" type="int"/>
              <bind entities:saveto="child_name" nodeset="/data/child/child_name" type="string"/>
              <bind jr:preload="uid" nodeset="/data/meta/instanceID" readonly="true()" type="string"/>
              <bind calculate=" /data/num_children " nodeset="/data/meta/instanceName" type="string"/>
              <bind calculate="1" nodeset="/data/meta/entity/@create" readonly="true()" type="string"/>
              <bind nodeset="/data/meta/entity/@id" readonly="true()" type="string"/>
              <setvalue event="odk-instance-first-load" readonly="true()" ref="/data/meta/entity/@id" type="string" value="uuid()"/>
              <bind calculate="concat(&quot;Num children:&quot;,  /data/num_children )" nodeset="/data/meta/entity/label" readonly="true()" type="string"/>
            </model>
          </h:head>
          <h:body>
            <input ref="/data/num_children">
              <label>Num Children</label>
            </input>
            <group ref="/data/child">
              <label>Child</label>
              <repeat nodeset="/data/child">
                <input ref="/data/child/child_name">
                  <label>Child Name</label>
                </input>
              </repeat>
            </group>
          </h:body>
        </h:html>
        `;
        const alice = await service.login('alice');
        await alice.post('/v1/projects/1/forms?publish=true')
          .send(form)
          .set('Content-Type', 'application/xml')
          .expect(400)
          .then(({ body }) => {
            body.code.should.equal(400.25);
            body.details.reason.should.equal('Cannot save properties from a repeat on an entity outside of a repeat.');
          });
      }));

      it('should publish dataset when any dataset creating form is published', testService(async (service) => {
        const alice = await service.login('alice');

        await alice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await alice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity.replace(/simpleEntity/g, 'simpleEntity2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await alice.get('/v1/projects/1/datasets')
          .expect(200)
          .then(({ body }) => {
            body[0].name.should.be.eql('people');
          });

        await alice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.name.should.be.eql('people');
          });

      }));

      describe('dataset name conflicts via Form upload and publishing', () => {
        it('should allow two forms to refrence the same dataset if the case is exactly the same', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // also dataset "people"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.get('/v1/projects/1/datasets')
            .expect(200)
            .then(({ body }) => {
              body.length.should.equal(1);
              body[0].name.should.equal('people');
            });
        }));

        it('should not allow a form to be uploaded if dataset name conflicts with existing published dataset', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "PEOPLE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PEOPLE'");
            });

          // dataset "People", should not work to auto-publish form either
          await alice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="People"')
              .replace(/simpleEntity/g, 'simpleEntity3'))
            .set('Content-Type', 'application/xml')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'People'");
            });
        }));

        it('should not allow the second form to publish a dataset that will have a name conflict', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "PEOPLE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity2/draft/publish')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PEOPLE'");
            });
        }));

        it('should not allow the second form to publish (with new version) a dataset that will have a name conflict', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "PEOPLE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity2/draft/publish?version=123')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PEOPLE'");
            });
        }));

        it('should prevent name conflicts when there are multiple draft datasets with different capitalization', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "PEOPLE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "People"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="People"')
              .replace(/simpleEntity/g, 'simpleEntity3'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
            .expect(200);

          // dataset "PeOpLe"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PeOpLe"')
              .replace(/simpleEntity/g, 'simpleEntity4'))
            .set('Content-Type', 'application/xml')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PeOpLe'");
            });

          await alice.post('/v1/projects/1/forms/simpleEntity2/draft/publish')
            .expect(409)
            .then(({ body }) => {
              body.code.should.equal(409.16);
              body.message.should.startWith("A dataset named 'people' exists and you provided 'PEOPLE'");
            });
        }));

        it('should allow forms that match exisitng datasets even when there are other drafts with different capitalizations', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "PEOPLE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace('dataset="people"', 'dataset="PEOPLE"')
              .replace(/simpleEntity/g, 'simpleEntity2'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "people" (same as first)
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity3'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          // publish "people"
          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
            .expect(200);

          // dataset "people" (same as first/published)
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity4'))
            .set('Content-Type', 'application/xml')
            .expect(200);
        }));

        it('should allow forms with same name in a different project to be published', testService(async (service) => {
          const alice = await service.login('alice');

          const newProjectId = await service.login('alice', (asAlice) =>
            asAlice.post('/v1/projects')
              .send({ name: 'Second Project' })
              .then(({ body }) => body.id));

          // dataset "people" in project 1
          await alice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "people" in new project
          await alice.post(`/v1/projects/${newProjectId}/forms`)
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.post(`/v1/projects/${newProjectId}/forms/simpleEntity/draft/publish`)
            .expect(200);
        }));
      });

      describe('dataset properties name conflicts via Form upload', () => {
        it('should reject if property name differ by just capitalization', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people" with property "first_name"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "people" with property "FIRST_NAME"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity2')
              .replace('first_name', 'FIRST_NAME'))
            .set('Content-Type', 'application/xml')
            .expect(409)
            .then(({ body }) => {
              body.message.should.match(/This form attempts to create new Entity properties that match with existing ones except for capitalization/);
            });
        }));

        it('should reject when publishing duplicate property with different capitalization', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people" with property "first_name" - draft only
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "people" with property "FIRST_NAME" - published
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity2')
              .replace('first_name', 'FIRST_NAME'))
            .set('Content-Type', 'application/xml')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
            .expect(409)
            .then(({ body }) => {
              body.message.should.match(/This form attempts to create new Entity properties that match with existing ones except for capitalization/);
            });
        }));

        it('should reject when new Form draft has duplicate property with different capitalization', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people" with property "first_name"
          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          // dataset "people" with property "FIRST_NAME" - draft
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity
              .replace(/simpleEntity/g, 'simpleEntity2')
              .replace('first_name', 'FIRST_NAME'))
            .set('Content-Type', 'application/xml')
            .expect(409)
            .then(({ body }) => {
              body.message.should.match(/This form attempts to create new Entity properties that match with existing ones except for capitalization/);
            });
        }));

        it('reject if the Form contains duplicate properties with different capitalization', testService(async (service) => {
          const alice = await service.login('alice');

          // dataset "people" with properties "age" and "AGE"
          await alice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity.replace('first_name', 'AGE'))
            .set('Content-Type', 'application/xml')
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.25);
              body.message.should.be.eql('The entity definition within the form is invalid. Multiple Form Fields cannot be saved to a single property.');
            });

        }));

        it('should not reject for existing duplicate properties', testService(async (service, container) => {
          const alice = await service.login('alice');

          await alice.post('/v1/projects/1/forms?publish=True')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await container.run(sql`UPDATE ds_properties SET name='FIRST_NAME' WHERE name='age'`);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft')
            .expect(200);

          await alice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=v2')
            .expect(200);
        }));
      });

      describe('updating datasets through new form drafts', () => {
        it('should update a dataset with a new draft and be able to upload multiple drafts', testService(async (service) => {
          const asAlice = await service.login('alice');

          // Upload a form and then create a new draft version
          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
              .expect(200)
              .then(() => asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
                .send(testData.forms.simpleEntity)
                .set('Content-Type', 'application/xml')
                .expect(200))
              .then(() => asAlice.get('/v1/projects/1/forms/simpleEntity/draft')
                .set('X-Extended-Metadata', 'true')
                .expect(200)
                .then(({ body }) => {
                  body.entityRelated.should.equal(true);
                })));

          await asAlice.get('/v1/projects/1/datasets')
            .expect(200)
            .then(({ body }) => {
              body[0].name.should.be.eql('people');
            });

          await asAlice.get('/v1/projects/1/datasets/people')
            .expect(200)
            .then(({ body }) => {
              body.name.should.be.eql('people');
              body.properties.length.should.be.eql(2);
            });
        }));

        it('should return a Problem if updated form has invalid dataset properties', testService(async (service) => {
          const asAlice = await service.login('alice');
          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'application/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity.replace('first_name', 'name'))
              .set('Content-Type', 'application/xml')
              .expect(400)
              .then(({ body }) => {
                body.code.should.equal(400.25);
                body.details.reason.should.equal('Invalid entity property name.');
              }));
        }));
      });

      describe('warnings about moved meta entity and label fields', () => {
        it('should not warn about moved entity and label fields', testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.repeatEntityHousehold)
            .set('Content-Type', 'application/xml')
            .expect(200);

          const repeatEntityWithoutHousehold = `<?xml version="1.0"?>
<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:ev="http://www.w3.org/2001/xml-events" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:jr="http://openrosa.org/javarosa" xmlns:orx="http://openrosa.org/xforms" xmlns:odk="http://www.opendatakit.org/xforms" xmlns:entities="http://www.opendatakit.org/xforms/entities">
    <h:head>
        <h:title>Household and people</h:title>
        <model odk:xforms-version="1.0.0" entities:entities-version="2025.1.0">
            <instance>
                <data id="repeatEntityHousehold" version="2">
                    <household_id/>
                    <members>
                        <num_people/>
                        <person>
                            <name/>
                            <age/>
                            <meta>
                                <entity dataset="people" create="1" id="">
                                    <label/>
                                </entity>
                            </meta>
                        </person>
                    </members>
                    <meta>
                        <instanceID/>
                    </meta>
                </data>
            </instance>
            <bind nodeset="/data/household_id" type="string"/>
            <bind nodeset="/data/members/num_people" type="int"/>
            <bind nodeset="/data/members/person/name" type="string" entities:saveto="full_name"/>
            <bind nodeset="/data/members/person/age" type="int" entities:saveto="age"/>
            
            <bind nodeset="/data/members/person/meta/entity/@id" type="string"/>
            <setvalue event="odk-instance-first-load odk-new-repeat" ref="/data/members/person/meta/entity/@id" value="uuid()"/>
            <bind nodeset="/data/members/person/meta/entity/label" calculate="../../../name" type="string"/>
            <bind nodeset="/data/meta/instanceID" type="string" readonly="true()" jr:preload="uid"/>
        </model>
    </h:head>
    <h:body>
        <input ref="/data/household_id">
            <label>Enter the household ID</label>
        </input>
        <group ref="/data/members">
            <label>Household information</label>
            <input ref="/data/members/num_people">
                <label>Number of people in the household</label>
            </input>
            <group ref="/data/members/person">
                <label>Enter information about each person of the household</label>
                <repeat nodeset="/data/members/person">
                    <input ref="/data/members/person/name">
                        <label>First name</label>
                    </input>
                    <input ref="/data/members/person/age">
                        <label>Age</label>
                    </input>
                </repeat>
            </group>
        </group>
    </h:body>
</h:html>`;

          const repeatEntityWithoutMembers = `<?xml version="1.0"?>
<h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:ev="http://www.w3.org/2001/xml-events" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:jr="http://openrosa.org/javarosa" xmlns:orx="http://openrosa.org/xforms" xmlns:odk="http://www.opendatakit.org/xforms" xmlns:entities="http://www.opendatakit.org/xforms/entities">
    <h:head>
        <h:title>Household and people</h:title>
        <model odk:xforms-version="1.0.0" entities:entities-version="2025.1.0">
            <instance>
                <data id="repeatEntityHousehold" version="2">
                    <household_id/>
                    <members>
                        <num_people/>
                        <person>
                            <name/>
                            <age/>
                        </person>
                    </members>
                    <meta>
                        <instanceID/>
                        <entity dataset="households" id="" create="1">
                            <label/>
                        </entity>
                    </meta>
                </data>
            </instance>
            <bind nodeset="/data/household_id" type="string" entities:saveto="hh_id"/>
            <bind nodeset="/data/members/num_people" type="int" entities:saveto="count"/>
            <bind nodeset="/data/members/person/name" type="string"/>
            <bind nodeset="/data/members/person/age" type="int"/>
            
            <bind nodeset="/data/meta/instanceID" type="string" readonly="true()" jr:preload="uid"/>
            <bind nodeset="/data/meta/entity/@id" type="string" readonly="true()"/>
            <setvalue ref="/data/meta/entity/@id" event="odk-instance-first-load" type="string" readonly="true()" value="uuid()"/>
            <bind nodeset="/data/meta/entity/label" calculate="concat(&quot;Household:&quot;,  /data/household_id )" type="string" readonly="true()"/>
        </model>
    </h:head>
    <h:body>
        <input ref="/data/household_id">
            <label>Enter the household ID</label>
        </input>
        <group ref="/data/members">
            <label>Household information</label>
            <input ref="/data/members/num_people">
                <label>Number of people in the household</label>
            </input>
            <group ref="/data/members/person">
                <label>Enter information about each person of the household</label>
                <repeat nodeset="/data/members/person">
                    <input ref="/data/members/person/name">
                        <label>First name</label>
                    </input>
                    <input ref="/data/members/person/age">
                        <label>Age</label>
                    </input>
                </repeat>
            </group>
        </group>
    </h:body>
</h:html>`;

          await asAlice.post('/v1/projects/1/forms/repeatEntityHousehold/draft')
            .send(repeatEntityWithoutHousehold)
            .set('Content-Type', 'application/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms/repeatEntityHousehold/draft')
            .send(repeatEntityWithoutMembers)
            .set('Content-Type', 'application/xml')
            .expect(200);
        }));
      });

      describe('dataset-specific verbs', () => {
        describe('dataset.create', () => {
          it('should NOT allow a new form that creates a dataset without user having dataset.create verb @slow', testServiceFullTrx(async (service, { run }) => {
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.create') WHERE system in ('manager')`);

            const asBob = await service.login('bob');

            await asBob.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(403);

            // shouldn't work with immediate publish, either
            await asBob.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow "creating" of a dataset when the dataset exists but unpublished @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.create') WHERE system in ('manager')`);

            // Alice can upload first version of form that creates unpublished "people" dataset
            await asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Should not be OK for bob to "create" people dataset
            await asBob.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity
                .replace('simpleEntity', 'simpleEntity2'))
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow updating a form about an unpublished dataset, which is similar to creating that dataset @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.create') WHERE system in ('manager')`);

            // Alice can upload first version of form that creates unpublished "people" dataset
            await asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Should not be OK for bob to update this form
            await asBob.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow updating a draft that creates a dataset without user having dataset.create verb @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.create') WHERE system in ('manager')`);

            // Alice can upload first version of form
            await asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Bob cannot upload second version because it creates a new dataset
            await asBob.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity.replace(/people/g, 'trees'))
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow unpublished dataset to be published on form publish if user does not have dataset.create verb @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.create') WHERE system in ('manager')`);

            // Alice can upload first version of form
            await asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Bob should not be able to publish form because it will publish the new dataset
            await asBob.post('/v1/projects/1/forms/simpleEntity/draft/publish')
              .expect(403);
          }));
        });

        describe('dataset.update', () => {
          it('should NOT allow a new form that updates a dataset without user having dataset.update verb @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');

            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.update') WHERE system in ('manager')`);

            await asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200);

            // Form mentions properties 'age' and 'first_name' in dataset 'people'
            // But Bob is not allowed to add these new properties to an existing dataset.
            await asBob.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(403);

            // shouldn't work with immediate publish, either
            await asBob.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow update draft that updates a dataset without user having dataset.update verb @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.update') WHERE system in ('manager')`);

            // Alice can upload first version of form
            await asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            await asBob.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity.replace('saveto="age"', 'saveto="birth_year"'))
              .set('Content-Type', 'text/xml')
              .expect(403);
          }));

          it('should NOT allow unpublished properties to be published on form publish if user does not have dataset.update verb @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.update') WHERE system in ('manager')`);

            // Alice can upload and publish first version of form
            await asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Alice can upload new version of form with new property
            await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity
                .replace('saveto="age"', 'saveto="birth_year"')
                .replace('orx:version="1.0"', 'orx:version="2.0"')
              )
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Bob should not be able to publish form because it will publish the new property
            await asBob.post('/v1/projects/1/forms/simpleEntity/draft/publish')
              .expect(403);
          }));

          it('should ALLOW update of form draft that does not modify existing dataset @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.update') WHERE system in ('manager')`);

            // Alice can upload first version of form
            await asAlice.post('/v1/projects/1/forms?publish=true')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);

            // Should be OK for bob to update draft if not updating dataset
            await asBob.post('/v1/projects/1/forms/simpleEntity/draft')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);
          }));

          it('should ALLOW new form about existing dataset that does not update it @slow', testServiceFullTrx(async (service, { run }) => {
            const asAlice = await service.login('alice');
            const asBob = await service.login('bob');
            await run(sql`UPDATE roles SET verbs = (verbs - 'dataset.update') WHERE system in ('manager')`);

            // Alice can create the dataset
            await asAlice.post('/v1/projects/1/datasets')
              .send({ name: 'people' })
              .expect(200);

            // And create the properties
            await asAlice.post('/v1/projects/1/datasets/people/properties')
              .send({ name: 'age' })
              .expect(200);
            await asAlice.post('/v1/projects/1/datasets/people/properties')
              .send({ name: 'first_name' })
              .expect(200);

            // Should be OK for bob to upload form that uses existing dataset and properties
            await asBob.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity)
              .set('Content-Type', 'text/xml')
              .expect(200);
          }));
        });
      });
    });

    describe('dataset audit logging at /projects/:id/forms POST', () => {
      it('should not log dataset creation when form is not published', testService(async (service, { Audits }) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'text/xml')
            .expect(200));

        const audit = await Audits.getLatestByAction('dataset.create');
        audit.should.equal(Option.none());
      }));

      it('should not log dataset modification when form is not published', testService(async (service, { Audits }) => {
        await service.login('alice', (asAlice) =>
          asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'text/xml')
            .expect(200)
            .then(() => asAlice.post('/v1/projects/1/forms')
              .send(testData.forms.simpleEntity
                .replace('simpleEntity', 'simpleEntity2')
                .replace('first_name', 'color_name'))
              .set('Content-Type', 'text/xml')
              .expect(200)));

        const audit = await Audits.getLatestByAction('dataset.update');

        audit.should.equal(Option.none());
      }));

      it('should log appropriate sequence of form and dataset events', testService(async (service) => {

        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'text/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity.replace('orx:version="1.0"', 'orx:version="draft1"').replace(/first_name/g, 'nickname'))
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish');

        await asAlice.get('/v1/audits?action=nonverbose')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(7);
            body.map(a => a.action).should.eql([
              'form.update.publish',
              'dataset.update',
              'form.update.draft.set',
              'form.update.publish',
              'dataset.create',
              'form.create',
              'user.session.create'
            ]);
          });
      }));

      it('should not log dataset modification when no new property is added', testService(async (service, { Audits }) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'text/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=v2')
          .expect(200);

        const audit = await Audits.getLatestByAction('dataset.update');

        audit.should.equal(Option.none());
      }));

      it('should log dataset publishing with properties in audit log', testService(async (service, { Audits }) => {

        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'text/xml')
          .expect(200);

        await Audits.getLatestByAction('dataset.create')
          .then(o => o.get())
          .then(audit => audit.details.should.eql({ properties: ['first_name', 'age'] }));

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity
            .replace('simpleEntity', 'simpleEntity2')
            .replace('first_name', 'color_name'))
          .set('Content-Type', 'text/xml')
          .expect(200);

        await Audits.getLatestByAction('dataset.update')
          .then(o => o.get())
          .then(audit => audit.details.should.eql({ properties: ['first_name', 'age', 'color_name',] }));

      }));

      describe('uploading forms that UPDATE but do not create entities', () => {
        it('should be able to add properties to datasets', testService(async (service) => {
          const asAlice = await service.login('alice');
          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'text/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.updateEntity
              .replace('entities:saveto="first_name"', 'entities:saveto="nickname"'))
            .set('Content-Type', 'text/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/updateEntity/draft/dataset-diff')
            .expect(200)
            .then(({ body }) => {
              body.should.be.eql([
                {
                  name: 'people',
                  isNew: false,
                  properties: [
                    { name: 'first_name', isNew: false, inForm: false },
                    { name: 'nickname', isNew: true, inForm: true },
                    { name: 'age', isNew: false, inForm: true }
                  ]
                }
              ]);
            });

          await asAlice.post('/v1/projects/1/forms/updateEntity/draft/publish');

          await asAlice.get('/v1/projects/1/forms/updateEntity/dataset-diff')
            .expect(200)
            .then(({ body }) => {
              body.should.be.eql([
                {
                  name: 'people',
                  properties: [
                    { name: 'first_name', inForm: false },
                    { name: 'nickname', inForm: true },
                    { name: 'age', inForm: true }
                  ]
                }
              ]);
            });
        }));

        it('should be able to have an update entity form with no savetos', testService(async (service) => {
          const asAlice = await service.login('alice');
          await asAlice.post('/v1/projects/1/forms?publish=true')
            .send(testData.forms.simpleEntity)
            .set('Content-Type', 'text/xml')
            .expect(200);

          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.updateEntity
              .replace('entities:saveto="first_name"', '')
              .replace('entities:saveto="age"', ''))
            .set('Content-Type', 'text/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/updateEntity/draft/dataset-diff')
            .expect(200)
            .then(({ body }) => {
              body.should.be.eql([
                {
                  name: 'people',
                  isNew: false,
                  properties: [
                    { name: 'first_name', isNew: false, inForm: false },
                    { name: 'age', isNew: false, inForm: false }
                  ]
                }
              ]);
            });

          await asAlice.post('/v1/projects/1/forms/updateEntity/draft/publish');

          await asAlice.get('/v1/projects/1/forms/updateEntity/dataset-diff')
            .expect(200)
            .then(({ body }) => {
              body.should.be.eql([
                {
                  name: 'people',
                  properties: [
                    { name: 'first_name', inForm: false },
                    { name: 'age', inForm: false }
                  ]
                }
              ]);
            });
        }));

        it('should create dataset if it does not exist and and log it', testService(async (service) => {
          const asAlice = await service.login('alice');
          await asAlice.post('/v1/projects/1/forms')
            .send(testData.forms.updateEntity)
            .set('Content-Type', 'text/xml')
            .expect(200);

          await asAlice.get('/v1/projects/1/forms/updateEntity/draft/dataset-diff')
            .expect(200)
            .then(({ body }) => {
              body.should.be.eql([
                {
                  name: 'people',
                  isNew: true, // Dataset is new
                  properties: [
                    { name: 'first_name', isNew: true, inForm: true },
                    { name: 'age', isNew: true, inForm: true }
                  ]
                }
              ]);
            });

          await asAlice.post('/v1/projects/1/forms/updateEntity/draft/publish');

          await asAlice.get('/v1/projects/1/datasets/people')
            .expect(200)
            .then(({ body }) => {
              body.name.should.be.eql('people');
              body.properties.map(p => p.name).should.eql(['first_name', 'age']);
            });

          await asAlice.get('/v1/audits?action=dataset.create')
            .expect(200)
            .then(({ body: audits }) => {
              audits[0].details.should.eql({ properties: ['first_name', 'age'] });
            });
        }));
      });
    });

    describe('dataset property interaction with intermediate form schemas and purging uneeded drafts', () => {
      it('should clean up form fields and dataset properties of unneeded drafts', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity)
          .expect(200);

        // ignoring warning about removing a field
        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft?ignoreWarnings=true')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity.replace('orx:version="1.0"', 'orx:version="draft1"').replace(/first_name/g, 'nickname'))
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .set('Content-Type', 'application/xml')
          .send(testData.forms.simpleEntity.replace('orx:version="1.0"', 'orx:version="draft"'))
          .expect(200);

        // there are expected to be
        // 2 defs of this form (published and new draft)
        // 6 form fields of original form (and new form): 3 entity related fields and 3 question fields
        // ideally only 4 ds property fields, but 2 from deleted def are still there
        await Promise.all([
          container.oneFirst(sql`select count(*) from form_defs as fd join forms as f on fd."formId" = f.id where f."xmlFormId"='simpleEntity'`),
          container.oneFirst(sql`select count(*) from form_fields as fs join forms as f on fs."formId" = f.id where f."xmlFormId"='simpleEntity'`),
          container.oneFirst(sql`select count(*) from ds_property_fields`),
        ])
          .then((counts) => counts.should.eql([2, 6, 6]));

      }));
    });
  });

  describe('form schemas and dataset properties', () => {
    it('should populate entity properties based on correct form schema', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity)
        .expect(200);

      // Submission to old (and only) version of form should have only age filled in
      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // Upload a new version of the form with saveto added to hometown
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity
          .replace('<bind nodeset="/data/hometown" type="string"/>', '<bind nodeset="/data/hometown" type="string" entities:saveto="hometown"/>'))
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=2.0')
        .expect(200);

      // Submission to old version of form should make entity with age filled in
      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.two)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Submission to new version of form should make entity with hometown filled in
      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.three.replace('version="1.0"', 'version="2.0"'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // Upload a new version of the form with saveto removed from age
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity
          .replace('<bind nodeset="/data/age" type="int" entities:saveto="age"/>', '<bind nodeset="/data/age" type="int"/>')
          .replace('<bind nodeset="/data/hometown" type="string"/>', '<bind nodeset="/data/hometown" type="string" entities:saveto="hometown"/>'))
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=3.0')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.four.replace('version="1.0"', 'version="3.0"'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // Submission 1 - should just have name and age
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.should.have.property('data').which.is.eql({ age: '88', first_name: 'Alice' });
        });

      // Submission 2 - should also just have name and age
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789aaa')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.should.have.property('data').which.is.eql({ age: '30', first_name: 'Jane' });
        });

      // Submission 3 - should have name, age and hometown filled in
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789bbb')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.should.have.property('data').which.is.eql({ age: '40', hometown: 'Toronto', first_name: 'John' });
        });

      // Submission 4 - should have name and hometown filled in, NO age
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789ccc')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.should.have.property('data').which.is.eql({ first_name: 'Robert', hometown: 'Seattle' });
        });
    }));

    // c#551 issue, <entity/> tag has no children
    it('should allow update where no label or no properties are updated and entity block is childless', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      const form = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="brokenForm" orx:version="1.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" create="" update="" baseVersion="" trunkVersion="" branchId=""/>
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(form)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'First Label',
          data: { age: '11' }
        })
        .expect(200);

      const sub = `<data xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" id="brokenForm" version="1.0">
        <meta>
          <instanceID>one</instanceID>
          <orx:instanceName>one</orx:instanceName>
          <entity baseVersion="1" dataset="people" id="12345678-1234-4123-8234-123456789abc" update="1" />
        </meta>
      </data>`;

      await asAlice.post('/v1/projects/1/forms/brokenForm/submissions')
        .send(sub)
        .expect(200);

      await exhaust(container);

      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/versions')
        .expect(200)
        .then(({ body: versions }) => {
          versions[1].version.should.equal(2);
          versions[1].baseVersion.should.equal(1);
          versions[1].label.should.equal('First Label');
          versions[1].data.should.eql({ age: '11' });
          versions[1].dataReceived.should.eql({});
        });

      await asAlice.get('/v1/projects/1/forms/brokenForm/submissions/one/audits')
        .expect(200)
        .then(({ body: logs }) => {
          logs[0].action.should.equal('entity.update.version');
        });
    }));

    // c#552 issue, can't add label to entity update form that previously didnt have label
    it('should allow label to be added to entity block in new version of form', testService(async (service) => {
      const asAlice = await service.login('alice');

      const form = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="brokenForm" orx:version="1.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" create="" update="" baseVersion="" trunkVersion="" branchId="" />
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      const form2 = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="brokenForm" orx:version="2.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" create="" update="" baseVersion=""  trunkVersion="" branchId="">
                    <label/>
                  </entity>
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(form)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/brokenForm/draft')
        .send(form2)
        .set('Content-Type', 'application/xml')
        .expect(200);
    }));

    // c#553 issue, forms with and without entity label show different fields
    // (because entity was previously type 'unknown' instead of 'structure')
    it('should show same field type (structure) for meta/entity tag with and without children', testService(async (service) => {
      const asAlice = await service.login('alice');

      const form = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="updateWithoutLabel" orx:version="1.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" update="" baseVersion="" trunkVersion="" branchId=""/>
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(form)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Form with label nested under entity
      const form2 = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="updateWithLabel" orx:version="1.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" update="" baseVersion="" trunkVersion="" branchId="">
                    <label/>
                  </entity>
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(form2)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Compare form fields
      await asAlice.get('/v1/projects/1/forms/updateWithoutLabel/fields?odata=true')
        .then(({ body }) => {
          body[2].path.should.equal('/meta/entity');
          body[2].type.should.equal('structure');

          body.length.should.equal(3);
        });

      await asAlice.get('/v1/projects/1/forms/updateWithLabel/fields?odata=true')
        .then(({ body }) => {
          body[2].path.should.equal('/meta/entity');
          body[2].type.should.equal('structure');

          body[3].path.should.equal('/meta/entity/label');
          body.length.should.equal(4);
        });
    }));

    it('should gracefully handle error if incoming entity tag in sub has no attributes', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      const form = `<?xml version="1.0"?>
      <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
        <h:head>
          <model entities:entities-version="2024.1.0">
            <instance>
              <data id="brokenForm" orx:version="1.0">
                <age foo="bar"/>
                <meta>
                  <entity dataset="people" id="" update="" baseVersion="" trunkVersion="" branchId=""/>
                </meta>
              </data>
            </instance>
            <bind nodeset="/data/age" type="int" entities:saveto="age"/>
          </model>
        </h:head>
      </h:html>`;

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(form)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'First Label',
          data: { age: '11' }
        })
        .expect(200);

      const sub = `<data xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" id="brokenForm" version="1.0">
        <meta>
          <instanceID>one</instanceID>
          <orx:instanceName>one</orx:instanceName>
          <entity/>
        </meta>
      </data>`;

      await asAlice.post('/v1/projects/1/forms/brokenForm/submissions')
        .send(sub)
        .expect(200);

      await exhaust(container);

      await asAlice.get('/v1/projects/1/forms/brokenForm/submissions/one/audits')
        .expect(200)
        .then(({ body: logs }) => {
          logs[0].action.should.equal('entity.error');
          logs[0].details.errorMessage.should.equal('Required parameter dataset missing.');
        });
    }));
  });

  describe('dataset and entities should have isolated lifecycle', () => {
    it('should allow a form that has created an entity to be purged', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity)
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
        .send({ reviewState: 'approved' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity.replace('simpleEntity', 'simpleEntityDup'))
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntityDup/submissions')
        .send(testData.instances.simpleEntity.one
          .replace('simpleEntity', 'simpleEntityDup')
          .replace(/Alice/g, 'Jane')
          .replace('12345678-1234-4123-8234-123456789abc', '12345678-1234-4123-8234-123456789def'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.patch('/v1/projects/1/forms/simpleEntityDup/submissions/one')
        .send({ reviewState: 'approved' })
        .expect(200);

      await exhaust(container);

      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      await container.Forms.purge(true);

      await container.all(sql`SELECT * FROM entity_defs
        JOIN entity_def_sources ON entity_defs."sourceId" = entity_def_sources.id`)
        .then(eDefs => {
          // Ensures that we are only clearing submissionDefId of entities whose submission/form is purged
          should(eDefs.find(d => d.data.first_name === 'Alice').submissionDefId).be.null();
          should(eDefs.find(d => d.data.first_name === 'Jane').submissionDefId).not.be.null();
        });
    }));

    it('should return published dataset even if corresponding form is deleted', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity)
        .expect(200);

      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      await container.Forms.purge(true);

      await asAlice.get('/v1/projects/1/datasets')
        .expect(200)
        .then(({ body }) => {
          body.length.should.equal(1);
        });
    }));

    it('should keep dataset and its property status intact even if corresponding form is deleted', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity)
        .expect(200);

      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      await container.Forms.purge(true);

      // let's create another form that defines same dataset with a different property
      await asAlice.post('/v1/projects/1/forms')
        .set('Content-Type', 'application/xml')
        .send(testData.forms.simpleEntity
          .replace(/first_name/g, 'last_name')
          .replace(/simpleEntity/g, 'simpleEntityDup'))
        .expect(200);

      await asAlice.get('/v1/projects/1/forms/simpleEntityDup/draft/dataset-diff')
        .expect(200)
        .then(({ body }) => {
          body.should.be.eql([{
            name: 'people',
            isNew: false,
            properties: [
              { name: 'first_name', isNew: false, inForm: false },
              { name: 'last_name', isNew: true, inForm: true },
              { name: 'age', isNew: false, inForm: true }
            ]
          }]);
        });

    }));

  });

  // These tests test most everything about approvalRequired. They also test the
  // endpoint as a whole for updating dataset settings, including ownerOnly. We
  // test the specific behavior of ownerOnly in a separate test suite below, but
  // in this test suite, we test that ownerOnly can be updated.
  describe('updating dataset settings via PATCH (approvalRequired, ownerOnly, property filters)', () => {
    describe('PATCH /datasets/:name', () => {

      it('should return notfound if the dataset does not exist', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.patch('/v1/projects/1/datasets/nonexistent')
          .expect(404);
      }));

      it('should reject if the user cannot read', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const asChelsea = await service.login('chelsea');

        await asChelsea.patch('/v1/projects/1/datasets/people')
          .expect(403);
      }));

      it('should allow updating settings', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.should.containEql({ approvalRequired: false, ownerOnly: false });
          });
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true, ownerOnly: true })
          .expect(200)
          .then(({ body }) => {
            body.should.containEql({ approvalRequired: true, ownerOnly: true });
          });
      }));

      it('should disallow writing/changing dataset name', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true, name: 'frogs' })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/frogs')
          .expect(404);

        await asAlice.get('/v1/projects/1/datasets/people')
          .expect(200)
          .then(({ body }) => {
            body.name.should.equal('people');
          });

      }));

      it('should return bad request if value of convert query param is invalid', testService(async (service) => {

        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=dummy')
          .send({ approvalRequired: true })
          .expect(400)
          .then(({ body }) => {
            body.code.should.be.eql(400.8);
          });

      }));

      it('should return warning for approvalRequired if there are pending submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: false })
          .expect(400)
          .then(({ body }) => {
            body.code.should.be.eql(400.29);
            body.details.count.should.be.eql(1);
          });
      }));

      it('should not return a warning for ownerOnly by itself', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: true })
          .expect(200);
      }));

      it('should update dataset when pending submissions are draft or deleted', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .expect(200);

        // Draft submission
        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.delete('/v1/projects/1/forms/simpleEntity')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: false })
          .expect(200);
      }));

      it('should update approvalRequired without automatic conversions', testService(async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=false')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        // there are no entities
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.should.be.eql([]));

        // The audit log has `autoConvert: false`.
        await asAlice.get('/v1/audits?action=dataset.update&limit=1')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].details.should.eql({
              data: { approvalRequired: false },
              autoConvert: false
            });
          });
      }));

      it('should automatically convert pending submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        // There are no entities
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.length.should.be.eql(0));

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        await exhaust(container);

        // Entities are created now
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.length.should.be.eql(2));

        // The audit log has `autoConvert: true`.
        await asAlice.get('/v1/audits?action=dataset.update&limit=1')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].details.should.eql({
              data: { approvalRequired: false },
              autoConvert: true
            });
          });

        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs[0].should.be.an.Audit();
            logs[0].action.should.be.eql('entity.create');
            logs[0].actor.displayName.should.be.eql('Alice');

            logs[0].details.source.submission.should.be.a.Submission();
            logs[0].details.source.submission.xmlFormId.should.be.eql('simpleEntity');
            logs[0].details.source.submission.currentVersion.instanceName.should.be.eql('one');
            logs[0].details.source.submission.currentVersion.submitter.displayName.should.be.eql('Alice');
          });
      }));

      it('should not convert pending submissions after only ownerOnly is updated', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);

        // There are no entities.
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.be.equal(0);
          });

        // convert=true should be silently ignored if approvalRequired is not
        // specified.
        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ ownerOnly: true })
          .expect(200);
        await exhaust(container);

        // Still no entities.
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.be.equal(0);
          });
        // The audit log does not mention autoConvert, which is not relevant.
        await asAlice.get('/v1/audits?action=dataset.update&limit=1')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].details.should.eql({
              data: { ownerOnly: true }
            });
          });
      }));

      it('should not convert deleted submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        // There are no entities because approval is required
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.length.should.be.eql(0));

        // Delete the form which means submissions are to be deleted
        // Currently we don't have a way to delete a Submission
        await asAlice.delete('/v1/projects/1/forms/simpleEntity')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        await exhaust(container);

        // Still no Entities
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.length.should.be.eql(0));
      }));

      it('should not convert draft submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .expect(200);

        // Draft submission
        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200);

        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.should.be.eql([]));
      }));

      it('should log error if there is a problem in a submission while auto converting', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one.replace('<entities:label>Alice (88)</entities:label>', '')) //removing label
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.three.replace('create="1"', 'create="0"')) // don't create entity
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        // There are no entities
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => body.length.should.be.eql(0));

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        await exhaust(container);

        // One Entity is created
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.be.eql(1);
          });

        const entityErrors = await container.Audits.get(new QueryOptions({ args: { action: 'entity.error' } }));

        entityErrors.length.should.be.eql(1);
        entityErrors[0].details.errorMessage.should.match(/Required parameter label missing/);

      }));

      it('should use latest version of submission in pending submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // submission is edited to create different entity
        await asAlice.put('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send(testData.instances.simpleEntity.one
            .replace('id="uuid:12345678-1234-4123-8234-123456789abc"', 'id="uuid:12345678-1234-4123-8234-123456789bbb"')
            .replace('<instanceID>one', '<deprecatedID>one</deprecatedID><instanceID>one2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        await exhaust(container);

        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].uuid.should.equal('12345678-1234-4123-8234-123456789bbb');
          });
      }));

      it('should use latest version of submission (updated to not create entity) in pending submissions', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // submission is edited to create different entity
        await asAlice.put('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send(testData.instances.simpleEntity.one
            .replace('create="1"', 'create="0"')
            .replace('<instanceID>one', '<deprecatedID>one</deprecatedID><instanceID>one2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        await exhaust(container);

        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(0);
          });
      }));

      it('should do something reasonable with pending submissions when they contain entity updates', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // can use update form to make dataset populate via api
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.updateEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        // populate one entity
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789abc',
            label: 'Johnny Doe',
            data: { first_name: 'Johnny', age: '22' }
          })
          .expect(200);

        // I also want one actual submission create that needs approval to run
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.two) // uses UUID ending in 'aaa'
          .expect(200);

        // send update submissions!
        // this is an update so it will be processed without needing to be approved.
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.three) // uses UUID ending in 'abc' created above with REST API
          .set('Content-Type', 'application/xml')
          .expect(200);

        // this will also process the create entity submission, but it wont make an entity because
        // it hasn't been approved
        await exhaust(container);

        // at this point, the main entity has been updated
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200)
          .then(({ body: person }) => {
            person.currentVersion.data.age.should.equal('55');
            person.currentVersion.version.should.equal(2);
          });

        // the entity from simpleEntity.two has not yet been created because it needs submission approval
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789aaa')
          .expect(404);

        // send next update submission
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.three
            .replace('<instanceID>three</instanceID>', '<instanceID>three-2</instanceID>')
            .replace('<age>55</age>', '<age>66</age>'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // send next update submission
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.three
            .replace('<instanceID>three</instanceID>', '<instanceID>three-3</instanceID>')
            .replace('<age>55</age>', '<age>77</age>'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // exhaust hasn't run yet so the one create submission and three update submissions count as pending
        // central has no way to know if a submission is a create or update until it reads the submission.
        // even though one update submission has been applied, it still gets counted and gets another change
        // to be reprocessed.
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: false })
          .expect(400)
          .then(({ body }) => {
            body.code.should.be.eql(400.29);
            body.details.count.should.be.eql(4);
          });

        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200)
          .then(({ body }) => body.approvalRequired.should.be.false());

        // send another update submission
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.three
            .replace('<instanceID>three</instanceID>', '<instanceID>three-4</instanceID>')
            .replace('<age>55</age>', '<age>888</age>'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // at this point, none of the new submissions have been processed
        // the unprocessed audit log looks like this with the dataset.update event between some submission events
        const unprocessedAudits = await container.Audits.get(new QueryOptions({ condition: { processed: null } }));
        unprocessedAudits.map(a => a.action).should.eql([
          'submission.create',
          'dataset.update',
          'submission.create',
          'submission.create'
        ]);

        await exhaust(container);

        // main entity with many updates
        // events should all look like submission.create events (vs. dataset update events)
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/audits')
          .expect(200)
          .then(({ body: logs }) => {
            const updateDetails = logs.filter(log => log.action === 'entity.update.version').map(log => log.details);
            updateDetails.length.should.equal(4);
            updateDetails.filter(d => d.source.event.action === 'submission.create').length.should.equal(4);
            updateDetails.map(d => d.source.submission.instanceId).should.eql([
              'three-4', 'three-3', 'three-2', 'three'
            ]);
          });

        // other entity that was created
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789aaa/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs[0].action.should.equal('entity.create');
            logs[0].details.source.submission.xmlFormId.should.equal('simpleEntity');
            logs[0].details.source.submission.instanceId.should.equal('two');
            logs[0].details.source.event.action.should.equal('submission.create');
          });

        // the parent event of the entity def created from submission 'two'
        // should be the event that triggered converting all pending submissions
        const parentEventId = await container.oneFirst(sql`
        select eds.details->'parentEventId' as "parentEventId"
        from entity_defs as ed
        join entity_def_sources as eds on ed."sourceId" = eds.id
        where eds.details->'parentEventId' is not null
        and eds.details->'submission'->'instanceId' = to_jsonb('two'::text)`);

        const parentEvent = await container.one(sql`select * from audits where id = ${parentEventId}`);
        parentEvent.action.should.equal('dataset.update');
      }));

      describe('PATCH /projects/:id/datasets/:name accessFilter', () => {
        it('should set a property access filter', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['plot_id']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'plot_id' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'plot_id', actorProperty: 'plot_id' }] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'plot_id', actorProperty: 'plot_id' }] });
            });
        }));

        it('should replace all existing rules atomically', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['plot_id', 'region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'plot_id' }).expect(200);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'plot_id', actorProperty: 'plot_id' }] } })
            .expect(200);

          // Replace with a different set of rules
          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] });
            });
        }));

        it('should set multiple rules at once', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['plot_id', 'region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'plot_id' }).expect(200);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [
              { datasetProperty: 'plot_id', actorProperty: 'plot_id' },
              { datasetProperty: 'region', actorProperty: 'region' }
            ] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.type.should.equal('property');
              body.accessFilter.rules.length.should.equal(2);
            });
        }));

        it('should allow multiple rules using same dataset property', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['district']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'primaryDistrict' }).expect(200);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'secondaryDistrict' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [
              { datasetProperty: 'district', actorProperty: 'primaryDistrict' },
              { datasetProperty: 'district', actorProperty: 'secondaryDistrict' }
            ] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.type.should.equal('property');
              body.accessFilter.rules.length.should.equal(2);
            });
        }));

        it('should allow multiple rules using same actor property', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['assignedWorker', 'supervisor']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'staffId' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [
              { datasetProperty: 'assignedWorker', actorProperty: 'staffId' },
              { datasetProperty: 'supervisor', actorProperty: 'staffId' }
            ] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.type.should.equal('property');
              body.accessFilter.rules.length.should.equal(2);
            });
        }));

        it('should collapse duplicate rules', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [
              { datasetProperty: 'region', actorProperty: 'region' },
              { datasetProperty: 'region', actorProperty: 'region' }
            ] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ approvalRequired: false })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] });
            });
        }));

        it('should clear the filter when sent accessFilter: null', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['plot_id']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'plot_id' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'plot_id', actorProperty: 'plot_id' }] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: null })
            .expect(200)
            .then(({ body }) => {
              should.not.exist(body.accessFilter);
            });
        }));

        it('should set ownerOnly filter', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['plot_id']);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'ownerOnly' } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'ownerOnly' });
            });
        }));

        it('should switch from ownerOnly to property rules', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'ownerOnly' } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] });
              body.ownerOnly.should.be.false();
            });
        }));

        it('should switch from property rules to ownerOnly', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'ownerOnly' } })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'ownerOnly' });
            });
        }));

        it('should leave filter unchanged when accessFilter absent from body', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ approvalRequired: false })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] });
            });
        }));

        it('should reject empty rules array', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [] } })
            .expect(400);
        }));

        it('should reject rule missing datasetProperty', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ actorProperty: 'region' }] } })
            .expect(400);
        }));

        it('should clear property rules when legacy ownerOnly: true is sent', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          // Set property rules first
          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          // Switch to ownerOnly via legacy field — property rules should be cleared
          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ ownerOnly: true })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'ownerOnly' });
            });
        }));

        it('should leave property rules unchanged when legacy ownerOnly: false is sent', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          // Set property rules first
          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          // ownerOnly: false is a noop when ownerOnly is already off — property rules should be untouched
          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ ownerOnly: false })
            .expect(200)
            .then(({ body }) => {
              body.accessFilter.should.eql({ type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] });
            });
        }));

        it('should reject if property does not exist', testService(async (service) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'doesNotExist' }] } })
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.45);
              body.message.should.be.eql('There was a problem with the dataset access filter. Actor property \'doesNotExist\' does not exist.');
            });

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'doesNotExist', actorProperty: 'region' }] } })
            .expect(400)
            .then(({ body }) => {
              body.code.should.be.eql(400.45);
              body.message.should.be.eql('There was a problem with the dataset access filter. Dataset property \'doesNotExist\' does not exist.');
            });
        }));

        it('should log when a filter rule is added to a dataset', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          const audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: false,
              accessFilter: {
                type: 'property',
                rules: [{ datasetProperty: 'region', actorProperty: 'region' }]
              }
            }
          });
        }));

        it('should log when a filter rule is updated', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'district' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'district' }] } })
            .expect(200);

          const audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: false,
              accessFilter: {
                type: 'property',
                rules: [{ datasetProperty: 'region', actorProperty: 'district' }]
              }
            }
          });
        }));

        it('should log when a filter rule is removed', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: null })
            .expect(200);

          const audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: false,
              accessFilter: null
            }
          });
        }));

        it('should log changes to the dataset access mode', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);
          await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'ownerOnly' } })
            .expect(200);

          let audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: true,
              accessFilter: { type: 'ownerOnly' }
            }
          });

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
            .expect(200);

          audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: false,
              accessFilter: {
                type: 'property',
                rules: [{ datasetProperty: 'region', actorProperty: 'region' }]
              }
            }
          });

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ accessFilter: null })
            .expect(200);

          audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              ownerOnly: false,
              accessFilter: null
            }
          });
        }));

        it('should not include accessFilter in audit details when only approvalRequired is updated', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ approvalRequired: true })
            .expect(200);

          const audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              approvalRequired: true
            }
          });
        }));

        it('should not include accessFilter in audit details when both approvalRequired and ownerOnly are updated', testService(async (service, { Audits }) => {
          const asAlice = await service.login('alice');
          await createDataset(asAlice, 1, 'trees', ['region']);

          await asAlice.patch('/v1/projects/1/datasets/trees')
            .send({ approvalRequired: true, ownerOnly: true })
            .expect(200);

          const audit = await Audits.getLatestByAction('dataset.update').then(o => o.get());
          audit.details.should.eql({
            data: {
              approvalRequired: true,
              ownerOnly: true
            }
          });
        }));
      });
    });

    it('should include submission edits in pending submission count', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      // Upload form that creates an entity list and publish it
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Configure the entity list to create entities on submission approval
      await asAlice.patch('/v1/projects/1/datasets/people')
        .send({ approvalRequired: true })
        .expect(200);

      // Populate one entity
      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'Johnny Doe',
          data: { first_name: 'Johnny', age: '22' }
        })
        .expect(200);

      // Upload form that updates entities
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.updateEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Send submission
      await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
        .send(testData.instances.updateEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // Observe that entity was updated
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.data.age.should.equal('85');
          person.currentVersion.version.should.equal(2);
        });

      // The submission is part of this count because it's not approved
      // (don't convert yet)
      await asAlice.patch('/v1/projects/1/datasets/people')
        .send({ approvalRequired: false })
        .expect(400)
        .then(({ body }) => {
          body.code.should.equal(400.29);
          body.details.count.should.equal(1);
        });

      // Edit the submission
      await asAlice.patch('/v1/projects/1/forms/updateEntity/submissions/one')
        .send(testData.instances.updateEntity.one
          .replace('<instanceID>one', '<deprecatedID>one</deprecatedID><instanceID>one2')
          .replace('<age>85</age>', '<age>99</age>'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Should do nothing
      await exhaust(container);

      // Observe that nothing else happened with the entity
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.data.age.should.equal('85');
          person.currentVersion.version.should.equal(2);
        });

      // The submission is still part of the count
      await asAlice.patch('/v1/projects/1/datasets/people')
        .send({ approvalRequired: false })
        .expect(400)
        .then(({ body }) => {
          body.code.should.equal(400.29);
          body.details.count.should.equal(1);
        });

      // Convert the submission
      await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
        .send({ approvalRequired: false })
        .expect(200);

      // Observe that even though the submission got processed again, nothing changed with the entity
      await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200)
        .then(({ body: person }) => {
          person.currentVersion.data.age.should.equal('85');
          person.currentVersion.version.should.equal(2);
        });
    }));

    describe('central issue #547, reprocessing submissions that had previous entity errors', () => {
      it('should reprocess submission that only had metadata (review state changed) after previously generated entity.error', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Upload form that creates an entity list and publish it
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Configure the entity list to create entities on submission approval
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        // Create a submission that fails to create an entity (empty label)
        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one
            .replace('<entities:label>Alice (88)</entities:label>', ''))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Approve the submission.
        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs.filter((log => log.action === 'entity.error')).length.should.equal(1);
          });

        // Mark the submission as "has issues".
        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'hasIssues' })
          .expect(200);

        // Change the entity list and select yes to processing pending submissions.
        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200);

        await exhaust(container);

        // Observe that the submission that failed to create an entity has been reprocessed.
        // There are now two entity.errors
        await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs.filter((log => log.action === 'entity.error')).length.should.equal(2);

            const actions = logs.map(log => log.action);
            actions.should.eql([
              'entity.error', // second processing
              'submission.update', // set to hasIssue
              'entity.error', // first processing
              'submission.update', // approval
              'submission.create'
            ]);
          });
      }));

      it('should reprocess submission that was edited after previously generating entity.error', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Upload form that creates an entity list and publish it
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Configure the entity list to create entities on submission approval
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        // Create a submission that fails to create an entity (empty label)
        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one
            .replace('<entities:label>Alice (88)</entities:label>', ''))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Approve the submission.
        await asAlice.patch('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send({ reviewState: 'approved' })
          .expect(200);

        await exhaust(container);

        // Observe that it created an error
        await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs.filter((log => log.action === 'entity.error')).length.should.equal(1);
          });

        // Update the submission to resolve the error
        await asAlice.put('/v1/projects/1/forms/simpleEntity/submissions/one')
          .send(testData.instances.simpleEntity.one
            .replace('<instanceID>one', '<deprecatedID>one</deprecatedID><instanceID>one2'))
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Do not approve the submission yet
        // Check the unprocessed submissions
        const ds = await container.Datasets.get(1, 'people').then(o => o.get());
        const subs = await container.Datasets.getUnprocessedSubmissions(ds.id);
        subs.length.should.equal(1);

        // Change the entity list and select yes to processing pending submissions.
        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200);

        await exhaust(container);

        // Observe that the entity has now been created
        await asAlice.get('/v1/projects/1/datasets/people/entities')
          .expect(200)
          .then(({ body }) => {
            body.length.should.equal(1);
            body[0].uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          });

        // Observe that the submission that failed to create an entity HAS been reprocessed.
        // There is only one entity.error before the update.
        await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs.filter((log => log.action === 'entity.error')).length.should.equal(1);

            const actions = logs.map(log => log.action);
            actions.should.eql([
              'entity.create', // second processing
              'submission.update.version', // submission edited
              'entity.error', // first processing
              'submission.update', // approval
              'submission.create'
            ]);
          });
      }));

      it('should reprocessed an update caught up in the pending submission scenario ', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Upload form that creates an entity list and publish it
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Upload form that updates an entity list and publish it
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.updateEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Configure the entity list to create entities on submission approval
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ approvalRequired: true })
          .expect(200);

        // Create a submission that would create an entity on approval. Don't approve it yet.
        await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Create a submission that would update the entity created by the previous submission
        // (which doesn't exist yet because it hasn't been approved)
        await asAlice.post('/v1/projects/1/forms/updateEntity/submissions')
          .send(testData.instances.updateEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        // Observe that the update was processed immediately but resulted in an entity.error
        await asAlice.get('/v1/projects/1/forms/updateEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs[0].action.should.equal('entity.error');
          });

        // Observe that the entity was not created or updated yet
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(404);

        // Change the entity list and select yes to processing pending submissions.
        await asAlice.patch('/v1/projects/1/datasets/people?convert=true')
          .send({ approvalRequired: false })
          .expect(200);

        await exhaust(container);

        // Observe that the entity has now been created by reprocessing the creation sub
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);

        // Observe that the submission that failed to update an entity has been reprocessed successfully
        await asAlice.get('/v1/projects/1/forms/updateEntity/submissions/one/audits')
          .expect(200)
          .then(({ body: logs }) => {
            logs[0].action.should.equal('entity.update.version');
            logs[1].action.should.equal('entity.error');
          });

        // There is a second update because the entity was reprocessed
        await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/versions')
          .then(({ body: versions }) => {
            versions.length.should.equal(2);
          });
      }));
    });
  });

  describe('ownerOnly', () => {
    // Sets up the data for each test to follow.
    const createData = async (asAlice) => {
      // Create an entity list named people.
      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people', ownerOnly: true })
        .expect(200);

      // Publish a form that uses the entity list, linking a form attachment to
      // the entity list.
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml')
        .expect(200);
      await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments')
        .expect(200)
        .then(({ body }) => {
          const csv = body.find(attachment => attachment.name === 'people.csv');
          should.exist(csv);
          csv.datasetExists.should.be.true();
        });

      // Publish a form that updates the entity list. Actors who can only
      // submission.create, not entity.create, will use this form to create
      // entities.
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Have Alice create an entity.
      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789aaa',
          label: 'Made by Alice'
        })
        .expect(200);
    };
    const assignToProject = async (asAlice, asAssignee, role) => {
      const assigneeId = await asAssignee.get('/v1/users/current')
        .expect(200)
        .then(({ body }) => body.id);
      await asAlice.post(`/v1/projects/1/assignments/${role}/${assigneeId}`)
        .expect(200);
    };
    // Parses an entities .csv file, returning the entity labels.
    const parseLabels = (text) => {
      const rows = text.split('\n');
      rows.length.should.be.above(1);

      // Discard column headers.
      rows[0].should.match(/^(__id|name),label,/);
      rows.shift();

      // Discard the last row, which is empty.
      last(rows).should.equal('');
      rows.pop();

      return rows.map(row => {
        const match = row.match(/^[\w-]+,([^,]+),/);
        should.exist(match);
        return match[1];
      });
    };

    it('ignores the flag for an admin', testService(async (service) => {
      const [asAlice, asBob] = await service.login(['alice', 'bob']);
      await createData(asAlice);

      // Have Bob create an entity.
      await asBob.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'Made by Bob'
        })
        .expect(200);

      // All entities are returned to Alice.
      await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eqlInAnyOrder(['Made by Alice', 'Made by Bob']);
        });
      await asAlice.get('/v1/projects/1/datasets/people/entities.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eqlInAnyOrder(['Made by Alice', 'Made by Bob']);
        });
      await asAlice.get('/v1/projects/1/datasets/people.svc/Entities')
        .expect(200)
        .then(({ body }) => {
          const labels = body.value.map(entity => entity.label);
          labels.should.eqlInAnyOrder(['Made by Alice', 'Made by Bob']);
        });
    }));

    it('ignores the flag for a project manager', testService(async (service) => {
      const [asAlice, asBob] = await service.login(['alice', 'bob']);
      await createData(asAlice);

      // All entities (i.e., the one created by Alice) are returned to Bob.
      await asBob.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
      await asBob.get('/v1/projects/1/datasets/people/entities.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
      await asBob.get('/v1/projects/1/datasets/people.svc/Entities')
        .expect(200)
        .then(({ body }) => {
          const labels = body.value.map(entity => entity.label);
          labels.should.eql(['Made by Alice']);
        });
    }));

    it('ignores the flag for a project viewer', testService(async (service) => {
      const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
      await createData(asAlice);
      await assignToProject(asAlice, asChelsea, 'viewer');

      // All entities (i.e., the one created by Alice) are returned to Chelsea.
      await asChelsea.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
      await asChelsea.get('/v1/projects/1/datasets/people/entities.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
      await asChelsea.get('/v1/projects/1/datasets/people.svc/Entities')
        .expect(200)
        .then(({ body }) => {
          const labels = body.value.map(entity => entity.label);
          labels.should.eqlInAnyOrder(['Made by Alice']);
        });
    }));

    it('ignores the flag in /v1/test', testService(async (service) => {
      const asAlice = await service.login('alice');
      await createData(asAlice);

      // Create a form draft.
      await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft')
        .expect(200);
      const draftToken = await asAlice.get('/v1/projects/1/forms/consumeDatasets/draft')
        .expect(200)
        .then(({ body }) => body.draftToken);

      // All entities (i.e., the one created by Alice) are returned from /v1/test.
      await service.get(`/v1/test/${draftToken}/projects/1/forms/consumeDatasets/draft/attachments/people.csv`)
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
    }));

    it('limits entity access for a Data Collector', testService(async (service, container) => {
      const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
      await createData(asAlice);
      await assignToProject(asAlice, asChelsea, 'formfill');

      // Have Chelsea create an entity.
      await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);
      await exhaust(container);

      // Only the entity that Chelsea created is returned.
      await asChelsea.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Alice (88)']);
        });
    }));

    it('does not limit access if the flag is false', testService(async (service) => {
      const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
      await createData(asAlice);
      await assignToProject(asAlice, asChelsea, 'formfill');

      // Change ownerOnly to false.
      await asAlice.patch('/v1/projects/1/datasets/people')
        .send({ ownerOnly: false })
        .expect(200);

      // All entities (i.e., the one created by Alice) are returned to Chelsea.
      await asChelsea.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(({ text }) => {
          parseLabels(text).should.eql(['Made by Alice']);
        });
    }));

    // Most of these tests use testServiceFullTrx, because accurate timestamps
    // are important for verification. In contrast, testService wraps everything
    // in a transaction, which freezes some timestamps.
    describe('OpenRosa hash', () => {
      const getHash = async (asUser) => {
        const hash = await asUser.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200)
          .then(response => response.get('ETag').replaceAll('"', ''));

        // Check that the hash from the REST API matches the OpenRosa manifest.
        const { text: manifest } = await asUser.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200);
        manifest.replace(/\s/g, '').should.containEql(`<filename>people.csv</filename><hash>md5:${hash}</hash>`);

        return hash;
      };

      it('returns same hash as normal for users who can entity.list', testService(async (service, container) => {
        const [asAlice, asBob, asChelsea] = await service.login(['alice', 'bob', 'chelsea']);
        await createData(asAlice);
        assignToProject(asAlice, asChelsea, 'viewer');

        const originalHash = await getHash(asAlice);
        (await getHash(asBob)).should.equal(originalHash);
        (await getHash(asChelsea)).should.equal(originalHash);

        // Change ownerOnly to false.
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: false })
          .expect(200);
        // Delete the latest audit log entry about toggling ownerOnly, which
        // would affect the hash.
        await container.run(sql`DELETE FROM audits WHERE id = (SELECT MAX(id) FROM audits)`);

        (await getHash(asAlice)).should.equal(originalHash);
        (await getHash(asBob)).should.equal(originalHash);
        (await getHash(asChelsea)).should.equal(originalHash);
      }));

      it('returns different hash for a data collector', testService(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');
        (await getHash(asChelsea)).should.not.equal(await getHash(asAlice));
      }));

      it('returns same hash as normal for a data collector if flag is false', testService(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Change ownerOnly to false.
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: false })
          .expect(200);

        (await getHash(asChelsea)).should.equal(await getHash(asAlice));
      }));

      it('does not change hash of a different dataset', testService(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Create a new dataset that's set up similarly to people, but for which
        // ownerOnly is false.
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees', ownerOnly: false })
          .expect(200);
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.withAttachments
            .replace('id="withAttachments"', 'id="withTrees"')
            .replace('goodone.csv', 'trees.csv'))
          .set('Content-Type', 'application/xml')
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/trees/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789abc',
            label: 'elm'
          })
          .expect(200);

        // Alice and Chelsea get different hashes for people, but the same hash
        // for trees. The fact that ownerOnly is set on people does not affect
        // trees.
        (await getHash(asChelsea)).should.not.equal(await getHash(asAlice));
        const treeETagForAlice = await asAlice.get('/v1/projects/1/forms/withTrees/attachments/trees.csv')
          .expect(200)
          .then(response => {
            response.text.split('\n').length.should.equal(3);
            return response.get('ETag').replaceAll('"', '');
          });
        const treeETagForChelsea = await asChelsea.get('/v1/projects/1/forms/withTrees/attachments/trees.csv')
          .expect(200)
          .then(response => response.get('ETag').replaceAll('"', ''));
        treeETagForAlice.should.equal(treeETagForChelsea);
      }));

      it('changes hash after a data collector creates an entity @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');
        const originalHash = await getHash(asChelsea);

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);

        (await getHash(asChelsea)).should.not.equal(originalHash);
      }));

      it('does not change hash after someone else creates an entity @slow', testServiceFullTrx(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');
        const originalHash = await getHash(asChelsea);

        // Have Alice create a second entity.
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            uuid: '12345678-1234-4123-8234-123456789abc',
            label: 'Made by Alice (2)'
          })
          .expect(200);

        (await getHash(asChelsea)).should.equal(originalHash);
      }));

      it('changes hash after an entity is updated @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);
        const originalHash = await getHash(asChelsea);

        // Update the entity.
        await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
          .send({ data: { age: '120' } })
          .expect(200);
        (await getHash(asChelsea)).should.not.equal(originalHash);
      }));

      it('changes hash after an entity is deleted @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);
        const originalHash = await getHash(asChelsea);

        // Delete the entity.
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);
        (await getHash(asChelsea)).should.not.equal(originalHash);
      }));

      it('does not change hash after an entity is purged @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);
        const hash1 = await getHash(asChelsea);

        // Delete the entity.
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);
        const hash2 = await getHash(asChelsea);

        // Purge the entity.
        await container.Entities.purge(true);
        const hash3 = await getHash(asChelsea);
        hash3.should.equal(hash2);
        hash3.should.not.equal(hash1);
      }));

      it('changes hash after an entity is restored @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);
        const hash1 = await getHash(asChelsea);

        // Delete the entity.
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);
        const hash2 = await getHash(asChelsea);

        // Restore the entity.
        await asAlice.post('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/restore')
          .expect(200);
        const hash3 = await getHash(asChelsea);

        [hash1, hash2, hash3].should.be.unique();
      }));

      it('changes hash after an entity is undeleted, then another entity is deleted @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Have Chelsea create 3 entities.
        for (const name of ['one', 'three', 'four']) {
          // eslint-disable-next-line no-await-in-loop
          await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
            .send(testData.instances.simpleEntity[name])
            .set('Content-Type', 'application/xml')
            .expect(200);
          // eslint-disable-next-line no-await-in-loop
          await exhaust(container);
        }
        const hash1 = await getHash(asChelsea);

        // Delete `one`.
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200);
        const hash2 = await getHash(asChelsea);

        // Restore `one`, then delete `three`.
        await asAlice.post('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc/restore')
          .expect(200);
        await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789bbb')
          .expect(200);
        const hash3 = await getHash(asChelsea);

        [hash1, hash2, hash3].should.be.unique();
      }));

      it('changes hash after a dataset property is added @slow', testServiceFullTrx(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');
        const originalHash = await getHash(asChelsea);

        // Add an entity property.
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'foo' })
          .expect(200);

        (await getHash(asChelsea)).should.not.equal(originalHash);
      }));

      it('changes hash after a dataset property is deleted @slow', testServiceFullTrx(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        // Add an entity property.
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'foo' })
          .expect(200);
        const originalHash = await getHash(asChelsea);

        // Delete the property.
        await asAlice.delete('/v1/projects/1/datasets/people/properties/foo')
          .expect(200);
        (await getHash(asChelsea)).should.not.equal(originalHash);
      }));

      it('computes hash based on timestamps and the entity count @slow', testServiceFullTrx(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');

        const chelseaId = await asChelsea.get('/v1/users/current')
          .expect(200)
          .then(({ body }) => body.id);

        (await getHash(asChelsea)).should.equal(md5sum(JSON.stringify({
          owner: chelseaId,
          propertyList: ['age', 'first_name'],
          entities: 0,
          latestEntityCreatedOrUpdated: null,
        })));

        // Have Chelsea create an entity.
        await asChelsea.post('/v1/projects/1/forms/simpleEntity/submissions')
          .send(testData.instances.simpleEntity.one)
          .set('Content-Type', 'application/xml')
          .expect(200);
        await exhaust(container);
        const { createdAt } = await asAlice.get('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
          .expect(200)
          .then(({ body }) => body);
        (await getHash(asChelsea)).should.equal(md5sum(JSON.stringify({
          owner: chelseaId,
          propertyList: ['age', 'first_name'],
          entities: 1,
          latestEntityCreatedOrUpdated: createdAt
        })));

        // Update the entity.
        const { updatedAt } = await asAlice.patch('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
          .send({ data: { age: '120' } })
          .expect(200)
          .then(({ body }) => body);
        (await getHash(asChelsea)).should.equal(md5sum(JSON.stringify({
          owner: chelseaId,
          propertyList: ['age', 'first_name'],
          entities: 1,
          latestEntityCreatedOrUpdated: updatedAt,
        })));
      }));

      it('returns different hashes to two data collectors who both have zero owned entities', testService(async (service) => {
        // Two data collectors with ownerOnly=true and no entities each should still
        // get different hashes from each other, because the hash must include the
        // actor ID to prevent one user's cache from being incorrectly reused by another.
        const [asAlice, asBob, asChelsea] = await service.login(['alice', 'bob', 'chelsea']);
        await createData(asAlice);
        await assignToProject(asAlice, asChelsea, 'formfill');
        await assignToProject(asAlice, asBob, 'formfill');

        // Neither Chelsea nor Dana has created any entities. They should still
        // get different hashes because the actor ID is part of the hash.
        const chelseaHash = await getHash(asChelsea);
        const bobHash = await getHash(asBob);
        chelseaHash.should.not.equal(bobHash);
      }));
    });
  });

  describe('filter attached dataset', () => {
    it('should only return the entities that the user has access to based on property filter', testService(async (service) => {
      const asAlice = await service.login('alice');
      const { appUserA } = await setupDatasetsAndProperties(asAlice);

      // Set actor properties on the app user: region = "north", expertise = "oak"
      await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
        .send({ properties: { region: 'north', expertise: 'oak' } })
        .expect(200);

      // Fetch trees.csv as the app user
      await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(4); // 1 header + 3 north trees
          text.should.containEql('north');
          text.should.not.containEql('south');
        });
    }));

    it('should only segment entities if filter is set', testService(async (service) => {
      const asAlice = await service.login('alice');
      // access filter is on trees only, not set up on people
      const { appUserA } = await setupDatasetsAndProperties(asAlice);

      // Set actor properties on the app user: region = "north", expertise = "oak"
      await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
        .send({ properties: { region: 'north', expertise: 'oak' } })
        .expect(200);

      // Fetch people.csv as the app user before applying filter
      await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(3); // 1 header + 2 people with both species specialties
          text.should.containEql('oak');
          text.should.containEql('pine');
        });

      // Set up dataset filter on people: people.species to actor.expertise
      await asAlice.patch('/v1/projects/1/datasets/people')
        .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'species', actorProperty: 'expertise' }] } })
        .expect(200);

      // Fetch people.csv as the app user after applying filter
      await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(2); // 1 header + 1 oak
          text.should.containEql('oak');
          text.should.not.containEql('pine');
        });
    }));

    it('should return null set of entities if actor property is not set', testService(async (service) => {
      const asAlice = await service.login('alice');
      const { appUserA } = await setupDatasetsAndProperties(asAlice);

      // Don't set any properties on the app user

      // Fetch trees.csv as the app user
      await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(1); // 1 header only
        });
    }));

    it('should not return entities with property not set or if property does not match', testService(async (service) => {
      const asAlice = await service.login('alice');
      const { appUserA, appUserB } = await setupDatasetsAndProperties(asAlice);

      // Only set region on one of the app users
      await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
        .send({ properties: { region: 'west' } })
        .expect(200);

      // Add entities with null region property
      await createEntities(asAlice, 2, 1, 'trees', [], { species: 'willow' }, 'Willow Seedling');

      // Fetch trees.csv as the app user
      await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(1); // 1 header only (no west trees, shouldn't include blank tree)
        });

      await service.get(`/v1/key/${appUserB.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(1); // 1 header only (no blank region trees even if app user region is empty)
        });
    }));

    it('should return entities where any rule matches (OR semantics)', testService(async (service) => {
      const asAlice = await service.login('alice');

      // Create trees dataset with worker_id and supervisor_id properties
      await createDataset(asAlice, 1, 'trees', ['region', 'worker_id', 'supervisor_id']);

      // Entities assigned to different workers/supervisors (bob is supervisor of others)
      await createEntities(asAlice, 1, 1, 'trees', [], { region: 'north', worker_id: 'alice', supervisor_id: 'bob' }, 'Alice North Tree');
      await createEntities(asAlice, 1, 1, 'trees', [], { region: 'south', worker_id: 'bob', supervisor_id: 'diane' }, 'Bob South Tree');
      await createEntities(asAlice, 1, 1, 'trees', [], { region: 'east', worker_id: 'carol', supervisor_id: 'bob' }, 'Carol East Tree');
      await createEntities(asAlice, 1, 1, 'trees', [], { region: 'west', worker_id: 'diane', supervisor_id: 'alice' }, 'Diane West Tree');


      // Publish the form that consumes trees
      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml').expect(200);
      await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish').expect(200);

      // Set up actor property: staff_id
      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'staff_id' }).expect(200);

      // Set up two filter rules (OR): worker_id → staff_id, supervisor_id → staff_id
      await asAlice.patch('/v1/projects/1/datasets/trees')
        .send({ accessFilter: { type: 'property', rules: [
          { datasetProperty: 'worker_id', actorProperty: 'staff_id' },
          { datasetProperty: 'supervisor_id', actorProperty: 'staff_id' }
        ] } })
        .expect(200);

      // Create app user Bob with staff_id = "bob"
      const { body: appUserBob } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Bob' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserBob.id}`).expect(200);
      await asAlice.patch(`/v1/projects/1/app-users/${appUserBob.id}`)
        .send({ properties: { staff_id: 'bob' } })
        .expect(200);

      // Bob should see:
      // - 1 "Alice North Tree" entities (supervisor_id = 'bob')
      // - 1 "Bob South Tree" entities (worker_id = 'bob')
      // - 1 "Carol East Tree" entities (supervisor_id = 'bob')
      // But NOT "Diane West Tree" (worker_id = 'diane', supervisor_id = 'alice')
      await service.get(`/v1/key/${appUserBob.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(4); // 1 header + 3 entities
          text.should.containEql('Alice North Tree');
          text.should.containEql('Bob South Tree');
          text.should.containEql('Carol East Tree');
          text.should.not.containEql('Diane West Tree');
        });
    }));

    it('should filter with same actor property mapped to different entity properties (supervisor vs. worker)', testService(async (service) => {
      // A community health program tracks household visits as entities.
      // Every actor has one property: staffId.
      // Each visit entity records:
      //   - assignedWorker: the staff ID of the field worker who owns the visit
      //   - supervisor: the staff ID of that worker's supervisor
      // Rule 1: entity.assignedWorker = actor.staffId  (worker sees their own visits)
      // Rule 2: entity.supervisor = actor.staffId      (supervisor sees all visits they oversee)
      const asAlice = await service.login('alice');

      await createDataset(asAlice, 1, 'visits', ['assignedWorker', 'supervisor']);

      // Visit 1: assigned to worker1, supervised by supervisor1
      await createEntities(asAlice, 1, 1, 'visits', [], { assignedWorker: 'worker1', supervisor: 'supervisor1' }, 'Visit by worker1');
      // Visit 2: assigned to worker2, supervised by supervisor1
      await createEntities(asAlice, 1, 1, 'visits', [], { assignedWorker: 'worker2', supervisor: 'supervisor1' }, 'Visit by worker2');
      // Visit 3: assigned to worker3, supervised by supervisor2
      await createEntities(asAlice, 1, 1, 'visits', [], { assignedWorker: 'worker3', supervisor: 'supervisor2' }, 'Visit by worker3');

      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.consumeDatasets.replace('people.csv', 'visits.csv'))
        .set('Content-Type', 'application/xml').expect(200);
      await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish').expect(200);

      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'staffId' }).expect(200);

      // Two filter rules using the same actor property (staffId) but different entity properties
      await asAlice.patch('/v1/projects/1/datasets/visits')
        .send({ accessFilter: { type: 'property', rules: [
          { datasetProperty: 'assignedWorker', actorProperty: 'staffId' },
          { datasetProperty: 'supervisor', actorProperty: 'staffId' }
        ] } })
        .expect(200);

      // worker1 sees only their own visit (matched via assignedWorker)
      const { body: appUserWorker1 } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Worker 1' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserWorker1.id}`).expect(200);
      await asAlice.patch(`/v1/projects/1/app-users/${appUserWorker1.id}`)
        .send({ properties: { staffId: 'worker1' } }).expect(200);

      await service.get(`/v1/key/${appUserWorker1.token}/projects/1/forms/consumeDatasets/attachments/visits.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(2); // 1 header + 1 visit
          text.should.containEql('Visit by worker1');
          text.should.not.containEql('Visit by worker2');
          text.should.not.containEql('Visit by worker3');
        });

      // supervisor1 sees visits by worker1 and worker2 (matched via supervisor)
      const { body: appUserSupervisor1 } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Supervisor 1' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserSupervisor1.id}`).expect(200);
      await asAlice.patch(`/v1/projects/1/app-users/${appUserSupervisor1.id}`)
        .send({ properties: { staffId: 'supervisor1' } }).expect(200);

      await service.get(`/v1/key/${appUserSupervisor1.token}/projects/1/forms/consumeDatasets/attachments/visits.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(3); // 1 header + 2 visits
          text.should.containEql('Visit by worker1');
          text.should.containEql('Visit by worker2');
          text.should.not.containEql('Visit by worker3');
        });
    }));

    it('should filter with different actor properties mapped to different entity properties', testService(async (service) => {
      // An actor has actor.homeDistrict = "east" and actor.assignedRegion = "north".
      // Entities have two properties: entity.district and entity.region.
      // Rule 1: entity.district = actor.homeDistrict
      // Rule 2: entity.region = actor.assignedRegion
      // Actor sees any entity where their home district matches OR their assigned region matches.
      const asAlice = await service.login('alice');

      await createDataset(asAlice, 1, 'trees', ['district', 'region']);

      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'east', region: 'south' }, 'East District Tree'); // matches Rule 1
      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'west', region: 'north' }, 'North Region Tree'); // matches Rule 2
      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'east', region: 'north' }, 'East+North Tree'); // matches both rules
      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'west', region: 'south' }, 'West South Tree'); // matches neither

      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml').expect(200);
      await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish').expect(200);

      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'homeDistrict' }).expect(200);
      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'assignedRegion' }).expect(200);

      // Two rules: different actor properties AND different entity properties
      await asAlice.patch('/v1/projects/1/datasets/trees')
        .send({ accessFilter: { type: 'property', rules: [
          { datasetProperty: 'district', actorProperty: 'homeDistrict' },
          { datasetProperty: 'region', actorProperty: 'assignedRegion' }
        ] } })
        .expect(200);

      const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'East/North Worker' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`).expect(200);
      await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
        .send({ properties: { homeDistrict: 'east', assignedRegion: 'north' } }).expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(4); // 1 header + 3 matching entities
          text.should.containEql('East District Tree');
          text.should.containEql('North Region Tree');
          text.should.containEql('East+North Tree');
          text.should.not.containEql('West South Tree');
        });
    }));

    it('should filter with different actor properties mapped to the same entity property (multi-territory)', testService(async (service) => {
      // An actor has actor.primaryDistrict = "east" and actor.secondaryDistrict = "north".
      // Entities have one property: entity.district.
      // Rule 1: entity.district = actor.primaryDistrict
      // Rule 2: entity.district = actor.secondaryDistrict
      // Actor sees entities from their primary OR secondary district.
      const asAlice = await service.login('alice');

      await createDataset(asAlice, 1, 'trees', ['district']);

      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'east' }, 'East Tree'); // matches Rule 1 (primaryDistrict)
      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'north' }, 'North Tree'); // matches Rule 2 (secondaryDistrict)
      await createEntities(asAlice, 1, 1, 'trees', [], { district: 'west' }, 'West Tree'); // matches neither

      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml').expect(200);
      await asAlice.post('/v1/projects/1/forms/consumeDatasets/draft/publish').expect(200);

      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'primaryDistrict' }).expect(200);
      await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'secondaryDistrict' }).expect(200);

      // Two rules: different actor properties, same entity property
      await asAlice.patch('/v1/projects/1/datasets/trees')
        .send({ accessFilter: { type: 'property', rules: [
          { datasetProperty: 'district', actorProperty: 'primaryDistrict' },
          { datasetProperty: 'district', actorProperty: 'secondaryDistrict' }
        ] } })
        .expect(200);

      const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Multi-territory Worker' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`).expect(200);
      await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
        .send({ properties: { primaryDistrict: 'east', secondaryDistrict: 'north' } }).expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets/attachments/trees.csv`)
        .expect(200)
        .then(({ text }) => {
          const rows = text.trim().split('\n');
          rows.length.should.equal(3); // 1 header + 2 matching entities
          text.should.containEql('East Tree');
          text.should.containEql('North Tree');
          text.should.not.containEql('West Tree');
        });
    }));

    describe('Etag / open rosa hash with dataset user property filters', () => {
      const getHash = async (asUser) => {
        const hash = await asUser.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
          .expect(200)
          .then(response => response.get('ETag').replaceAll('"', ''));

        // Check that the hash from the REST API matches the OpenRosa manifest.
        const { text: manifest } = await asUser.get('/v1/projects/1/forms/consumeDatasets/manifest')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200);
        manifest.replace(/\s/g, '').should.containEql(`<filename>people.csv</filename><hash>md5:${hash}</hash>`);

        return hash;
      };

      const getHashAppUser = async (service, token) => {
        const hash = await service.get(`/v1/key/${token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
          .expect(200)
          .then(response => response.get('ETag').replaceAll('"', ''));

        // Check that the hash from the REST API matches the OpenRosa manifest.
        const { text: manifest } = await service.get(`/v1/key/${token}/projects/1/forms/consumeDatasets/manifest`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200);
        manifest.replace(/\s/g, '').should.containEql(`<filename>people.csv</filename><hash>md5:${hash}</hash>`);

        return hash;
      };

      const countEntities = (service, asUser = null, token = null) => {
        if (!token)
          return asUser.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
            .expect(200)
            .then((response) => response.text.split('\n').length - 2);
        else
          return service.get(`/v1/key/${token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
            .expect(200)
            .then((response) => response.text.split('\n').length - 2);
      };

      // Creates the people dataset, publishes the consumeDatasets form, seeds two
      // entities (one north, one south), and creates an app user assigned to the form.
      // Returns { asAlice, appUser }.
      const setupPeopleDatasetWithAppUser = async (service) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'region' })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({
            source: { name: 'people.csv', size: 100 },
            entities: [
              { label: 'Keri (north)', data: { region: 'north' } },
              { label: 'Bob (south)', data: { region: 'south' } },
            ]
          })
          .expect(200);

        const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'Survey Worker - region NORTH' }).expect(200);
        await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`).expect(200);

        return { asAlice, appUser };
      };

      it('hash changes for alice AND for app user when entity outside segment is added @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Before the filter is applied, both see the same hash and all entities
        const hashBeforeFilter = await getHashAppUser(service, appUser.token);
        hashBeforeFilter.should.equal(await getHash(asAlice));
        (await countEntities(service, asAlice)).should.equal(2);
        (await countEntities(service, null, appUser.token)).should.equal(2);

        // Set up actor properties, dataset filter, and assign region 'north' to the app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // After filter: Alice still sees all 2, app user only sees the 1 north entity
        (await countEntities(service, asAlice)).should.equal(2);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        const aliceHashAfterFilter = await getHash(asAlice);
        const appUserHashAfterFilter = await getHashAppUser(service, appUser.token);
        aliceHashAfterFilter.should.not.equal(appUserHashAfterFilter);

        // Add a new entity outside the app user's segment (south)
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'Joe (south)', data: { region: 'south' } })
          .expect(200);

        // Alice now sees 3 entities and her hash changed
        (await countEntities(service, asAlice)).should.equal(3);
        (await getHash(asAlice)).should.not.equal(aliceHashAfterFilter);

        // App user still sees only 1 entity
        (await countEntities(service, null, appUser.token)).should.equal(1);
        // Their hash has changed because we over-invalidate
        (await getHashAppUser(service, appUser.token)).should.not.equal(appUserHashAfterFilter);
      }));

      it('hash changes for app user when filter rules are first added @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties and assign region 'north' to the app user (no filter yet)
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // Before filter: app user sees all entities
        const hashBeforeFilter = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(2);

        // Apply the property filter rule (no entity data has changed)
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // Hash must change even though no entity was added or updated —
        // the filter rule itself is now part of the hash input
        const hashAfterFilter = await getHashAppUser(service, appUser.token);
        hashAfterFilter.should.not.equal(hashBeforeFilter);

        // App user now only sees the 1 north entity
        (await countEntities(service, null, appUser.token)).should.equal(1);
      }));

      it('hash changes for app user when filter rules are removed @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, assign region 'north' to the app user, and apply filter
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // With filter active: app user sees only 1 north entity
        const hashWithFilter = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Remove the filter (no entity data has changed)
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: null })
          .expect(200);

        // Hash must change even though no entity was added or updated —
        // the filter rule is no longer part of the hash input
        const hashAfterRemove = await getHashAppUser(service, appUser.token);
        hashAfterRemove.should.not.equal(hashWithFilter);

        // App user now sees all 2 entities again
        (await countEntities(service, null, appUser.token)).should.equal(2);
      }));

      it('hash changes for app user when their actor property value changes @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'otherProp' });

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'anotherProp' });

        // Set up actor properties, apply filter, and assign region 'north' to the app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // App user sees only the 1 north entity
        const hashAsNorth = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Change the app user's region to 'south' (no entity data has changed)
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'south' } })
          .expect(200);

        // Hash must change even though no entity was added or updated —
        // the actor's property value is now part of the hash input via filterRules.
        // Without this, the device wouldn't know to re-download and would serve stale data.
        const hashAsSouth = await getHashAppUser(service, appUser.token);
        hashAsSouth.should.not.equal(hashAsNorth);

        // App user now sees the 1 south entity instead
        (await countEntities(service, null, appUser.token)).should.equal(1);
      }));

      it('hash changes for app user when their actor property value is assigned for the first time @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties and apply filter — but do NOT assign a value to the app user yet
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // Fail-closed: app user has no property value, so they see 0 entities
        const hashWithNoValue = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(0);

        // Assign 'north' to the app user for the first time (no entity data has changed)
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // Hash must change — the actor's value went from null to 'north',
        // so the device must re-download to get the newly visible entities.
        // Without this, the device would serve an empty dataset indefinitely.
        const hashWithValue = await getHashAppUser(service, appUser.token);
        hashWithValue.should.not.equal(hashWithNoValue);

        // App user now sees the 1 north entity
        (await countEntities(service, null, appUser.token)).should.equal(1);
      }));

      it('two app users with different property values get different hashes @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser: northUser } = await setupPeopleDatasetWithAppUser(service);

        // Create a second app user assigned to the same form
        const { body: southUser } = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'Survey Worker - region SOUTH' }).expect(200);
        await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${southUser.id}`).expect(200);

        // Set up actor properties, apply filter, and assign different regions to each user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${northUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${southUser.id}`)
          .send({ properties: { region: 'south' } })
          .expect(200);

        // Each user sees only their segment
        (await countEntities(service, null, northUser.token)).should.equal(1);
        (await countEntities(service, null, southUser.token)).should.equal(1);

        // Their hashes must be different — each encodes a different actor property value
        const northHash = await getHashAppUser(service, northUser.token);
        const southHash = await getHashAppUser(service, southUser.token);
        northHash.should.not.equal(southHash);
      }));

      it('when user has no property set, hash changes when filter is added AND ALSO when entities are added outside the empty segment @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Before filter: app user sees all entities
        const hashBeforeFilter = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(2);

        // Apply filter with no value assigned to app user (fail-closed)
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // Hash changes when filter is applied — null value is encoded in filterRules
        const hashFailClosed = await getHashAppUser(service, appUser.token);
        hashFailClosed.should.not.equal(hashBeforeFilter);
        (await countEntities(service, null, appUser.token)).should.equal(0);

        // Add more entities — but none match the app user's (null) segment
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'New (north)', data: { region: 'north' } })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'New (south)', data: { region: 'south' } })
          .expect(200);

        // Hash changes - we over-invalidate when using property filters
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashFailClosed);
        (await countEntities(service, null, appUser.token)).should.equal(0);
      }));

      it('hash changes when an entity in the app user segment is updated @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, apply filter, assign 'north' to app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // App user sees the 1 north entity
        const hashBefore = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Update the north entity (in the app user's segment)
        const { body: entities } = await asAlice.get('/v1/projects/1/datasets/people/entities').expect(200);
        const northEntity = entities.find(e => e.currentVersion.label === 'Keri (north)');
        await asAlice.patch(`/v1/projects/1/datasets/people/entities/${northEntity.uuid}?baseVersion=1`)
          .send({ data: { region: 'north' }, label: 'Keri (north) - updated' })
          .expect(200);

        // Hash must change — lastEntityUpdate for the app user's segment changed
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashBefore);
        (await countEntities(service, null, appUser.token)).should.equal(1);
      }));

      it('hash DOES change when an entity outside the app user segment is updated @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, apply filter, assign 'north' to app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // App user sees only the 1 north entity
        const hashBefore = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Update the south entity (outside the app user's segment)
        const { body: entities } = await asAlice.get('/v1/projects/1/datasets/people/entities').expect(200);
        const southEntity = entities.find(e => e.currentVersion.label === 'Bob (south)');
        await asAlice.patch(`/v1/projects/1/datasets/people/entities/${southEntity.uuid}?baseVersion=1`)
          .send({ data: { region: 'south' }, label: 'Bob (south) - updated' })
          .expect(200);

        // Hash changes even though the updated entity is not in the app user's segment because we over-invalidate
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashBefore);
        (await countEntities(service, null, appUser.token)).should.equal(1);
      }));

      it('hash changes when the filter rule mapping is changed @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Add a second dataset property 'district' and a second actor property 'district'
        await asAlice.post('/v1/projects/1/datasets/people/properties').send({ name: 'district' }).expect(200);
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'district' }).expect(200);

        // Apply filter: region → region
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north', district: 'east' } })
          .expect(200);

        const hashWithRegionFilter = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Change the filter rule to district → district (no entity data changed)
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'district', actorProperty: 'district' }] } })
          .expect(200);

        // Hash must change — the filter rule itself changed
        const hashWithDistrictFilter = await getHashAppUser(service, appUser.token);
        hashWithDistrictFilter.should.not.equal(hashWithRegionFilter);

        // App user now sees 0 entities (none have district = 'east')
        (await countEntities(service, null, appUser.token)).should.equal(0);
      }));

      it('hash changes for filtered app user when a new dataset property is added @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up filter: region → region, assign 'north' to app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        const hashBefore = await getHashAppUser(service, appUser.token);

        // Add a new dataset property (not part of the filter rule)
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'organization' })
          .expect(200);

        // Hash must change — the property addition creates an audit entry that
        // is part of the hash input (latestAuditEntry)
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashBefore);
      }));

      it('computes hash with filterRules included for filtered app user @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Add a second property 'district' and two actor properties
        await asAlice.post('/v1/projects/1/datasets/people/properties').send({ name: 'district' }).expect(200);
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'district' }).expect(200);

        // Apply two OR filter rules: region→region and district→district
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [
            { datasetProperty: 'region', actorProperty: 'region' },
            { datasetProperty: 'district', actorProperty: 'district' }
          ] } })
          .expect(200);

        // Assign region='north' and district='east' to the app user
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north', district: 'east' } })
          .expect(200);

        // Add a few more entities: north (in segment), east (in segment), south (out of segment)
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'Mara (east)', data: { region: 'south', district: 'east' } })
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'Dave (south)', data: { region: 'south', district: 'west' } })
          .expect(200);

        // Visible entities: Keri (region=north) yes, Bob (region=south, district=null) no,
        // Mara (region=south, district=east) yes, Dave (region=south, district=west) no
        (await countEntities(service, null, appUser.token)).should.equal(2);

        // Fetch the latest dataset.update audit entry timestamp, which happens to be the last entity.create event
        const { loggedAt: latestAuditEntry } = await asAlice.get('/v1/audits?limit=1')
          .expect(200)
          .then(({ body }) => body[0]);

        // filterRules are sorted by datasetProperty name (district before region).
        // Key order within each rule matches PostgreSQL JSONB output: value, actorProperty, datasetProperty
        const expectedFilterRules = [
          { value: 'east', actorProperty: 'district', datasetProperty: 'district' },
          { value: 'north', actorProperty: 'region', datasetProperty: 'region' },
        ];

        (await getHashAppUser(service, appUser.token)).should.equal(md5sum(JSON.stringify({
          owner: appUser.id,
          filterRules: expectedFilterRules,
          latestAuditEntry // the last event is the create event for the entity in the dataset
        })));
      }));

      it('changes hash in property-filtered after a dataset property is added @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, assign region 'north' to the app user, and apply filter
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // Get original hash with
        const originalHashWithFilter = await getHashAppUser(service, appUser.token);

        // Add an entity property.
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'foo' })
          .expect(200);

        (await getHashAppUser(service, appUser.token)).should.not.equal(originalHashWithFilter);
      }));

      it('changes hash in property-filtered after a dataset property is deleted @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, assign region 'north' to the app user, and apply filter
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);

        // Add an entity property.
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'foo' })
          .expect(200);

        // Get original hash with
        const originalHashWithFilter = await getHashAppUser(service, appUser.token);

        // Delete the property.
        await asAlice.delete('/v1/projects/1/datasets/people/properties/foo')
          .expect(200);
        (await getHashAppUser(service, appUser.token)).should.not.equal(originalHashWithFilter);
      }));

      it('hash changes and count changes when an entity in the segment is deleted @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, apply filter, assign 'north' to app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // App user sees only the 1 north entity
        const hashBefore = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Delete the north entity (in the app user's segment)
        const { body: entities } = await asAlice.get('/v1/projects/1/datasets/people/entities').expect(200);
        const northEntity = entities.find(e => e.currentVersion.label === 'Keri (north)');
        await asAlice.delete(`/v1/projects/1/datasets/people/entities/${northEntity.uuid}`)
          .expect(200);

        // Hash must change and count must drop to 0
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashBefore);
        (await countEntities(service, null, appUser.token)).should.equal(0);
      }));

      it('hash changes even when count stays the same (delete one, add one in segment) @slow', testServiceFullTrx(async (service) => {
        const { asAlice, appUser } = await setupPeopleDatasetWithAppUser(service);

        // Set up actor properties, apply filter, assign 'north' to app user
        await asAlice.post('/v1/projects/1/actor-properties').send({ name: 'region' }).expect(200);
        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'region', actorProperty: 'region' }] } })
          .expect(200);
        await asAlice.patch(`/v1/projects/1/app-users/${appUser.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        // App user sees only the 1 north entity
        const hashBefore = await getHashAppUser(service, appUser.token);
        (await countEntities(service, null, appUser.token)).should.equal(1);

        // Delete the north entity, then add a new north entity
        const { body: entities } = await asAlice.get('/v1/projects/1/datasets/people/entities').expect(200);
        const northEntity = entities.find(e => e.currentVersion.label === 'Keri (north)');
        await asAlice.delete(`/v1/projects/1/datasets/people/entities/${northEntity.uuid}`)
          .expect(200);
        await asAlice.post('/v1/projects/1/datasets/people/entities')
          .send({ label: 'New North Person', data: { region: 'north' } })
          .expect(200);

        // Count is still 1, but the hash must have changed
        (await countEntities(service, null, appUser.token)).should.equal(1);
        (await getHashAppUser(service, appUser.token)).should.not.equal(hashBefore);
      }));
    });
  });

  describe('Etag / open rosa hash with no filters', () => {
    // Common setup: create a people dataset, publish the consumeDatasets form,
    // and seed one entity. Returns { asAlice, entityUuid }.
    const setup = async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people' })
        .expect(200);
      await asAlice.post('/v1/projects/1/datasets/people/properties')
        .send({ name: 'age' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const { body: entity } = await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({ label: 'Alice', data: { age: '30' } })
        .expect(200);

      return { asAlice, entityUuid: entity.uuid };
    };

    const getHash = async (asAlice) => {
      const hash = await asAlice.get('/v1/projects/1/forms/consumeDatasets/attachments/people.csv')
        .expect(200)
        .then(r => r.get('ETag').replaceAll('"', ''));

      // Verify the REST ETag matches the OpenRosa manifest hash
      const { text: manifest } = await asAlice.get('/v1/projects/1/forms/consumeDatasets/manifest')
        .set('X-OpenRosa-Version', '1.0')
        .expect(200);
      manifest.replace(/\s/g, '').should.containEql(`<filename>people.csv</filename><hash>md5:${hash}</hash>`);

      return hash;
    };

    it('hash changes when an entity is added @slow', testServiceFullTrx(async (service) => {
      const { asAlice } = await setup(service);

      const hashBefore = await getHash(asAlice);

      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({ label: 'Bob', data: { age: '25' } })
        .expect(200);

      (await getHash(asAlice)).should.not.equal(hashBefore);
    }));

    it('hash changes when an entity is updated @slow', testServiceFullTrx(async (service) => {
      const { asAlice, entityUuid } = await setup(service);

      const hashBefore = await getHash(asAlice);

      await asAlice.patch(`/v1/projects/1/datasets/people/entities/${entityUuid}?baseVersion=1`)
        .send({ label: 'Alice - updated', data: { age: '31' } })
        .expect(200);

      (await getHash(asAlice)).should.not.equal(hashBefore);
    }));

    it('hash changes when an entity is deleted @slow', testServiceFullTrx(async (service) => {
      const { asAlice, entityUuid } = await setup(service);

      const hashBefore = await getHash(asAlice);

      await asAlice.delete(`/v1/projects/1/datasets/people/entities/${entityUuid}`)
        .expect(200);

      (await getHash(asAlice)).should.not.equal(hashBefore);
    }));

    it('two app users with no filter get the same hash @slow', testServiceFullTrx(async (service) => {
      const { asAlice } = await setup(service);

      const { body: appUserA } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Worker A' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserA.id}`).expect(200);

      const { body: appUserB } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Worker B' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUserB.id}`).expect(200);

      const hashA = await service.get(`/v1/key/${appUserA.token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
        .expect(200).then(r => r.get('ETag'));
      const hashB = await service.get(`/v1/key/${appUserB.token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
        .expect(200).then(r => r.get('ETag'));

      hashA.should.equal(hashB);
    }));

    it('alice (manager) and an app user get the same hash when there is no filter @slow', testServiceFullTrx(async (service) => {
      const { asAlice } = await setup(service);

      const { body: appUser } = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'Worker' }).expect(200);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`).expect(200);

      const aliceHash = await getHash(asAlice);
      const appUserHash = await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets/attachments/people.csv`)
        .expect(200).then(r => r.get('ETag'));

      aliceHash.should.equal(appUserHash.replaceAll('"', ''));
    }));

    it('hash changes when a property is added to the dataset', testService(async (service) => {
      const { asAlice } = await setup(service);

      const hashBefore = await getHash(asAlice);

      await asAlice.post('/v1/projects/1/datasets/people/properties')
        .send({ name: 'hometown' })
        .expect(200);

      (await getHash(asAlice)).should.not.equal(hashBefore);
    }));

    it('hash changes when a property is deleted from the dataset', testService(async (service) => {
      const { asAlice } = await setup(service);

      await asAlice.post('/v1/projects/1/datasets/people/properties')
        .send({ name: 'city' })
        .expect(200);

      const hashBefore = await getHash(asAlice);

      await asAlice.delete('/v1/projects/1/datasets/people/properties/city')
        .expect(200);

      (await getHash(asAlice)).should.not.equal(hashBefore);
    }));
  });

  // OpenRosa endpoint
  describe('GET /datasets/:name/integrity', () => {
    it('should return notfound if the dataset does not exist', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.get('/v1/projects/1/datasets/nonexistent/integrity')
        .set('X-OpenRosa-Version', '1.0')
        .expect(404);
    }));

    it('should reject if the user cannot read', testEntities(async (service) => {
      const asChelsea = await service.login('chelsea');

      await asChelsea.get('/v1/projects/1/datasets/people/integrity')
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
    }));

    it('should reject if requested by a user from another project', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .expect(200);

      const project2 = await asAlice.post('/v1/projects')
        .set('Content-Type', 'application/json')
        .send({ name: 'Additional Project' })
        .expect(200)
        .then(({ body }) => body);
      await asAlice.post(`/v1/projects/${project2.id}/forms?publish=true`)
        .send(testData.forms.simple.replace('id="simple"', 'id="consumeDatasets"'))
        .expect(200);

      const asChelsea = await service.login('chelsea');
      const chelseaId = await asChelsea.get('/v1/users/current')
        .expect(200)
        .then(({ body }) => body.id);
      await asAlice.post(`/v1/projects/${project2.id}/assignments/formfill/${chelseaId}`)
        .expect(200);

      await asAlice.get(`/v1/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200);

      await asChelsea.get(`/v1/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
    }));

    it('should reject if requested by an app-user of a deleted version of the same form', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .expect(200);

      const appUser = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'test' })
        .expect(200)
        .then(({ body }) => body);
      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`)
        .expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets.xml`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200);
      await service.get(`/v1/key/${appUser.token}/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200);

      await asAlice.delete(`/v1/projects/1/forms/consumeDatasets`)
        .expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
      await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets.xml`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(404);

      await asAlice.post('/v1/projects/1/forms?publish=true&ignoreWarnings=true')
        .send(testData.forms.consumeDatasets.replace('version="20260303145747"', 'version=2'))
        .expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/forms/consumeDatasets.xml`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
      await service.get(`/v1/key/${appUser.token}/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
    }));

    it('should happily return given no entities', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/people/integrity')
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.should.not.have.property('entity');
        });
    }));

    it('should return data for app-user with access to consuming Form', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const appUser = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'test' })
        .then(({ body }) => body);

      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`);

      await service.get(`/v1/key/${appUser.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789abc`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.entity.length.should.be.eql(2);
        });
    }));

    it('should reject for app-user if consuming Form is closed', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const appUser = await asAlice.post('/v1/projects/1/app-users')
        .send({ displayName: 'test' })
        .then(({ body }) => body);

      await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser.id}`);

      await asAlice.patch('/v1/projects/1/forms/consumeDatasets')
        .send({ state: 'closed' })
        .expect(200);

      await service.get(`/v1/key/${appUser.token}/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(403);
    }));

    it('should return with correct deleted value', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789abc`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.entity.length.should.be.eql(2);
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789aaa')
            .deleted.should.be.eql('false');
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789abc')
            .deleted.should.be.eql('true');
        });
    }));

    it('should return purged entities as well', testEntities(async (service, { Entities }) => {
      const asAlice = await service.login('alice');

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      await Entities.purge(true);

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789abc`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.entity.length.should.be.eql(2);
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789aaa')
            .deleted.should.be.eql('false');
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789abc')
            .deleted.should.be.eql('true');
        });
    }));

    it('should return only queried entities', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789abc`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          const { entity } = result.data.entities;
          entity.$.id.should.be.eql('12345678-1234-4123-8234-123456789abc');
          entity.deleted.should.be.eql('true');
        });
    }));

    it('should return only queried purged entities', testEntities(async (service, { Entities }) => {
      const asAlice = await service.login('alice');

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789aaa')
        .expect(200);

      await Entities.purge(true);

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789abc`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          const { entity } = result.data.entities;
          entity.$.id.should.be.eql('12345678-1234-4123-8234-123456789abc');
          entity.deleted.should.be.eql('true');
        });
    }));

    it('should return empty response if no id is provided', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.get(`/v1/projects/1/datasets/people/integrity`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.should.not.have.property('entity');
        });
    }));

    it('should return empty response if id is empty', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.should.not.have.property('entity');
        });
    }));

    // We can't really say it is deleted because that will cause Collect to remove it from its end
    // and what if that entity is not created yet (it's pending submission processing) hence it will
    // kill the purpose of this API
    it('should return deleted=false if uuid is not recognized', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      const unknownUuid = '12345678-1234-4123-8234-123456789fff';

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=${unknownUuid}`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          const { entity } = result.data.entities;
          entity.$.id.should.be.eql(unknownUuid);
          entity.deleted.should.be.eql('false');
        });
    }));

    it('should return with correct deleted value even when a given UUID is not recognized', testEntities(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      const unknownUuid = '12345678-1234-4123-8234-123456789fff';

      await asAlice.get(`/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789abc,${unknownUuid}`)
        .set('X-OpenRosa-Version', '1.0')
        .expect(200)
        .then(async ({ text }) => {
          const result = await xml2js.parseStringPromise(text, { explicitArray: false });
          result.data.entities.entity.length.should.be.eql(3);
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789aaa')
            .deleted.should.be.eql('false');
          result.data.entities.entity.find(e => e.$.id === '12345678-1234-4123-8234-123456789abc')
            .deleted.should.be.eql('true');
          result.data.entities.entity.find(e => e.$.id === unknownUuid)
            .deleted.should.be.eql('false');
        });
    }));

    describe('ownerOnly', () => {
      async function setupOwnerOnlyEntities(asAlice, service, container) {
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: true })
          .expect(200);

        const appUser1 = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'App User 1' })
          .then(({ body }) => body);
        const appUser2 = await asAlice.post('/v1/projects/1/app-users')
          .send({ displayName: 'App User 2' })
          .then(({ body }) => body);

        await asAlice.post(`/v1/projects/1/forms/simpleEntity/assignments/app-user/${appUser1.id}`).expect(200);
        await asAlice.post(`/v1/projects/1/forms/simpleEntity/assignments/app-user/${appUser2.id}`).expect(200);
        await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser1.id}`).expect(200);
        await asAlice.post(`/v1/projects/1/forms/consumeDatasets/assignments/app-user/${appUser2.id}`).expect(200);

        await service.post(`/v1/key/${appUser1.token}/projects/1/forms/simpleEntity/submissions`)
          .send(testData.instances.simpleEntity.two)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await service.post(`/v1/key/${appUser2.token}/projects/1/forms/simpleEntity/submissions`)
          .send(testData.instances.simpleEntity.three)
          .set('Content-Type', 'application/xml')
          .expect(200);

        await exhaust(container);

        return { appUser1, appUser2 };
      }

      it('should return deleted for entities that are created by other users', testService(async (service, container) => {
        const asAlice = await service.login('alice');
        const { appUser1, appUser2 } = await setupOwnerOnlyEntities(asAlice, service, container);

        await service.get(`/v1/key/${appUser1.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(2);

            entity.find(e => e.$.id.endsWith('aaa'))
              .deleted.should.be.eql('false');

            entity.find(e => e.$.id.endsWith('bbb'))
              .deleted.should.be.eql('true');
          });

        await service.get(`/v1/key/${appUser2.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(2);

            entity.find(e => e.$.id.endsWith('aaa'))
              .deleted.should.be.eql('true');

            entity.find(e => e.$.id.endsWith('bbb'))
              .deleted.should.be.eql('false');
          });
      }));

      it('should return not deleted for all entities if caller is project viewer', testService(async (service, container) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await setupOwnerOnlyEntities(asAlice, service, container);

        const chelseaId = await asChelsea.get('/v1/users/current')
          .expect(200)
          .then(({ body }) => body.id);
        await asAlice.post(`/v1/projects/1/assignments/viewer/${chelseaId}`)
          .expect(200);

        await asChelsea.get('/v1/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb')
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(2);

            entity.find(e => e.$.id.endsWith('aaa'))
              .deleted.should.be.eql('false');

            entity.find(e => e.$.id.endsWith('bbb'))
              .deleted.should.be.eql('false');
          });
      }));

      it('should return not deleted for all entities when ownerOnly is set to false', testService(async (service, container) => {
        const asAlice = await service.login('alice');
        const { appUser1, appUser2 } = await setupOwnerOnlyEntities(asAlice, service, container);

        await service.get(`/v1/key/${appUser1.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.find(e => e.$.id.endsWith('aaa')).deleted.should.be.eql('false');
            entity.find(e => e.$.id.endsWith('bbb')).deleted.should.be.eql('true');
          });

        await asAlice.patch('/v1/projects/1/datasets/people')
          .send({ ownerOnly: false })
          .expect(200);

        await service.get(`/v1/key/${appUser1.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.find(e => e.$.id.endsWith('aaa')).deleted.should.be.eql('false');
            entity.find(e => e.$.id.endsWith('bbb')).deleted.should.be.eql('false');
          });

        await service.get(`/v1/key/${appUser2.token}/projects/1/datasets/people/integrity?id=12345678-1234-4123-8234-123456789aaa,12345678-1234-4123-8234-123456789bbb`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.find(e => e.$.id.endsWith('aaa')).deleted.should.be.eql('false');
            entity.find(e => e.$.id.endsWith('bbb')).deleted.should.be.eql('false');
          });
      }));
    });

    describe('access filter', () => {
      const getTreeUuids = async (asAlice) => {
        const allTrees = await asAlice.get('/v1/projects/1/datasets/trees.svc/Entities')
          .expect(200)
          .then(({ body }) => body.value);

        return {
          northUuids: allTrees.filter(t => t.region === 'north').map(t => t.__id),
          southUuids: allTrees.filter(t => t.region === 'south').map(t => t.__id),
          oakUuids: allTrees.filter(t => t.species === 'oak').map(t => t.__id),
          pineUuids: allTrees.filter(t => t.species === 'pine').map(t => t.__id)
        };
      };

      it('should return deleted for entities for which app user has no access', testService(async (service) => {
        const asAlice = await service.login('alice');
        const { appUserA } = await setupDatasetsAndProperties(asAlice);

        const { northUuids, southUuids } = await getTreeUuids(asAlice);

        await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${northUuids.join(',')},${southUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const id of northUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('false');
            }
            for (const id of southUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('true');
            }
          });
      }));

      it('should return correct value for deleted when access filter rule is changed', testService(async (service) => {
        const asAlice = await service.login('alice');
        const { appUserA } = await setupDatasetsAndProperties(asAlice);

        const { northUuids, southUuids, oakUuids, pineUuids } = await getTreeUuids(asAlice);

        await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
          .send({ properties: { region: 'north', expertise: 'pine' } })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${northUuids.join(',')},${southUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const id of northUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('false');
            }
            for (const id of southUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('true');
            }
          });

        await asAlice.patch('/v1/projects/1/datasets/trees')
          .send({ accessFilter: { type: 'property', rules: [{ datasetProperty: 'species', actorProperty: 'expertise' }] } })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${oakUuids.join(',')},${pineUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const id of oakUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('true');
            }
            for (const id of pineUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('false');
            }
          });
      }));

      it('should return not deleted for all entities if caller is project viewer', testService(async (service) => {
        const [asAlice, asChelsea] = await service.login(['alice', 'chelsea']);
        await setupDatasetsAndProperties(asAlice);

        const chelseaId = await asChelsea.get('/v1/users/current')
          .expect(200)
          .then(({ body }) => body.id);
        await asAlice.post(`/v1/projects/1/assignments/viewer/${chelseaId}`)
          .expect(200);

        const { northUuids, southUuids } = await getTreeUuids(asAlice);

        await asChelsea.get(`/v1/projects/1/datasets/trees/integrity?id=${northUuids.join(',')},${southUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const e of entity) {
              e.deleted.should.be.eql('false');
            }
          });
      }));

      it('should return not deleted for all entities when access filter is removed', testService(async (service) => {
        const asAlice = await service.login('alice');
        const { appUserA } = await setupDatasetsAndProperties(asAlice);

        const { northUuids, southUuids } = await getTreeUuids(asAlice);

        await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${northUuids.join(',')},${southUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const id of northUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('false');
            }
            for (const id of southUuids) {
              entity.find(e => e.$.id === id).deleted.should.be.eql('true');
            }
          });

        await asAlice.patch('/v1/projects/1/datasets/trees')
          .send({ accessFilter: null })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${northUuids.join(',')},${southUuids.join(',')}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(5);

            for (const e of entity) {
              e.deleted.should.be.eql('false');
            }
          });
      }));

      it('should return correct values when queried with specific ids', testService(async (service) => {
        const asAlice = await service.login('alice');
        const { appUserA } = await setupDatasetsAndProperties(asAlice);

        const { northUuids, southUuids } = await getTreeUuids(asAlice);

        await asAlice.patch(`/v1/projects/1/app-users/${appUserA.id}`)
          .send({ properties: { region: 'north' } })
          .expect(200);

        await service.get(`/v1/key/${appUserA.token}/projects/1/datasets/trees/integrity?id=${northUuids[0]},${southUuids[0]}`)
          .set('X-OpenRosa-Version', '1.0')
          .expect(200)
          .then(async ({ text }) => {
            const result = await xml2js.parseStringPromise(text, { explicitArray: false });
            const { entity } = result.data.entities;
            entity.length.should.be.eql(2);

            entity.find(e => e.$.id === northUuids[0]).deleted.should.be.eql('false');
            entity.find(e => e.$.id === southUuids[0]).deleted.should.be.eql('true');
          });
      }));
    });
  });

  describe('api: DELETE /projects/:id/dataset/:name', () => {
    it('should reject unless the user can delete', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      const asChelsea = await service.login('chelsea');

      await asChelsea.delete('/v1/projects/1/datasets/trees')
        .expect(403);
    }));

    it('should delete the dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees')
        .expect(404);
    }));

    it('deleted dataset is not listed in the GET /datasets', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets')
        .expect(200)
        .then(({ body }) => {
          body.should.be.empty();
        });
    }));

    it('deleted dataset is listed in the GET /datasets?deleted=true', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets?deleted=true')
        .expect(200)
        .then(({ body }) => {
          body[0].id.should.be.aboveOrEqual(1);
          body[0].name.should.be.equal('trees');
        });
    }));

    it('should log the action in the audit log', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.get('/v1/audits?action=dataset.delete')
        .expect(200)
        .then(({ body }) => {
          body.length.should.equal(1);
          body[0].action.should.equal('dataset.delete');
        });
    }));

    it('should reject if there is a Form updating the dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
        });
    }));

    it('should reject if there is a draft Form updating the dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.simpleEntity.replace('simpleEntity', 'simpleEntityClone'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
          body.details.draftSourceForms.should.eql([
            { xmlFormId: 'simpleEntityClone', name: 'simpleEntityClone' }
          ]);
        });
    }));

    it('should reject if there is a draft Form and published Form updating the dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
          body.details.sourceForms.should.eql([{ xmlFormId: 'simpleEntity', name: 'simpleEntity' }]);
          body.details.draftSourceForms.should.eql([{ xmlFormId: 'simpleEntity', name: 'simpleEntity' }]);
        });
    }));

    it('should reject if there is a draft Form and a published Form write to different datasets', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity.replace('people', 'trees'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
        });

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
        });

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=2')
        .expect(200);

      // able to delete people because it is no longer written to by the Form
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);
    }));

    it('should reject if there is a Form consuming the dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'goodone' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.withAttachments)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/goodone')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
          body.details.linkedForms.should.eql([
            { xmlFormId: 'withAttachments', name: 'withAttachments' }
          ]);
        });
    }));

    it('should reject if there is a draft Form consuming the dataset @slow', testServiceFullTrx(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'goodone' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms')
        .send(testData.forms.withAttachments)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/goodone')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.21);
          body.details.draftLinkedForms.should.eql([
            { xmlFormId: 'withAttachments', name: 'withAttachments' }
          ]);
        });
    }));

    it('should not autolink Form attachment with the deleted dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'goodone' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/goodone')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.withAttachments)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.get('/v1/projects/1/forms/withAttachments/manifest')
        .set('X-OpenRosa-Version', '1.0')
        .then(({ text }) => {
          text.should.not.match(/goodone|entityList/);
        });
    }));

    it('should be able to recreate another dataset with the same name', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);
    }));

    it('should be able to recreate another dataset via Form definition with the same name of deleted dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/people/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789aaa',
          label: 'John Doe'
        })
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/people/entities')
        .expect(200)
        .then(({ body }) => {
          body.should.not.be.empty();
        });

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/people')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/people/entities')
        .expect(200)
        .then(({ body }) => {
          body.should.be.empty();
        });
    }));

    it('entities of deleted dataset should not be accessible via its name', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities')
        .expect(404);
    }));

    describe('subresources should not be accessible', () => {
      const entityUuid = uuid();

      const subresources = [
        '/v1/projects/1/datasets/trees/entities',
        '/v1/projects/1/datasets/trees/entities.geojson',
        '/v1/projects/1/datasets/trees/entities.csv',
        '/v1/projects/1/datasets/trees/entities/creators',
        `/v1/projects/1/datasets/trees/entities/${entityUuid}`,
        `/v1/projects/1/datasets/trees/entities/${entityUuid}/versions`,
        `/v1/projects/1/datasets/trees/entities/${entityUuid}/diffs`,
        `/v1/projects/1/datasets/trees/entities/${entityUuid}/audits`,
        `/v1/projects/1/datasets/trees/entities/${entityUuid}/geojson`,
      ];

      subresources.forEach(resource => {
        it(`should return 404 for ${resource}`, testService(async (service) => {
          const asAlice = await service.login('alice');

          await asAlice.post('/v1/projects/1/datasets')
            .send({ name: 'trees' })
            .expect(200);

          await asAlice.post('/v1/projects/1/datasets/trees/entities')
            .send({ label: 'the tree', uuid: entityUuid })
            .expect(200);

          await asAlice.delete('/v1/projects/1/datasets/trees')
            .expect(200);

          await asAlice.get(resource)
            .expect(404);
        }));
      });
    });

    it('should be able to delete the dataset after unlinking the Form', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(409);

      const formWithoutEntity = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="2.0"')
        .replace(/<meta>[\s\S]*?<\/meta>/g, '')
        .replace(/entities:saveto=".*"/g, '');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft?ignoreWarnings=true')
        .send(formWithoutEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);
    }));

    it('should return empty response for dataset-diff after unlinking', testService(async (service) => {
      const asAlice = await service.login('alice');

      // create a dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // upload a new form definition without entities (see previous test to do that) and publish it
      const formWithoutEntity = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="2.0"')
        .replace(/<meta>[\s\S]*?<\/meta>/g, '')
        .replace(/entities:saveto=".*"/g, '');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft?ignoreWarnings=true')
        .send(formWithoutEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.get('/v1/projects/1/forms/simpleEntity/dataset-diff')
        .expect(200)
        .then(({ body }) => {
          body.should.be.empty();
        });
    }));

    it('should not create entities from a submission in a deleted dataset', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      // create dataset via form definition
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // create a submission
      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const formWithoutEntity = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="2.0"')
        .replace(/<meta>[\s\S]*?<\/meta>/g, '')
        .replace(/entities:saveto=".*"/g, '');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft?ignoreWarnings=true')
        .send(formWithoutEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      await exhaust(container);

      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .expect(200)
        .then(({ body }) => {
          body[0].details.errorMessage.should.match(/dataset .* does not exist/);
        });

      const entities = await container.oneFirst(sql`SELECT COUNT(1) FROM entities`);
      entities.should.be.eql(0);
    }));

    it('should show entityAvailable: false in submission audits when dataset is soft-deleted', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // link the form to a different dataset
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity.replace('people', 'canadians'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=2')
        .expect(200);

      // soft-delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // submission audits should show datasetDeleted: true
      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .set('X-Extended-Metadata', true)
        .expect(200)
        .then(({ body }) => {
          const entityCreate = body.find(a => a.action === 'entity.create');
          entityCreate.details.entity.uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          entityCreate.details.entity.entityAvailable.should.equal(false);
        });
    }));

    it('should show entityAvailable: false in submission audits when dataset is purged', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // link the form to a different dataset
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity.replace('people', 'canadians'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=2')
        .expect(200);

      // soft-delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // purge the dataset
      await container.Datasets.purge(true, 1, 'people');

      // submission audits should show entityAvailable: false
      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .set('X-Extended-Metadata', true)
        .expect(200)
        .then(({ body }) => {
          const entityCreate = body.find(a => a.action === 'entity.create');
          entityCreate.details.entity.uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          entityCreate.details.entity.entityAvailable.should.equal(false);
        });
    }));

    it('should show entityAvailable: false if entity is deleted but dataset is still there', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // delete the entity (but not the dataset)
      await asAlice.delete('/v1/projects/1/datasets/people/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200);

      // submission audits should show entityAvailable: false
      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .set('X-Extended-Metadata', true)
        .expect(200)
        .then(({ body }) => {
          const entityCreate = body.find(a => a.action === 'entity.create');
          entityCreate.details.entity.uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          entityCreate.details.entity.entityAvailable.should.equal(false);
        });
    }));

    it('should show entityAvailable: true if entity and dataset both are there (not deleted)', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // submission audits should show entityAvailable: true
      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .set('X-Extended-Metadata', true)
        .expect(200)
        .then(({ body }) => {
          const entityCreate = body.find(a => a.action === 'entity.create');
          entityCreate.details.entity.uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          entityCreate.details.entity.entityAvailable.should.equal(true);
        });
    }));

    it('should show entityAvailable: false if a new dataset with the same name has been created', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await exhaust(container);

      // link the form to a different dataset
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity.replace('people', 'canadians'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish?version=2')
        .expect(200);

      // soft-delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people' })
        .expect(200);

      // submission audits should show datasetDeleted: true
      await asAlice.get('/v1/projects/1/forms/simpleEntity/submissions/one/audits')
        .set('X-Extended-Metadata', true)
        .expect(200)
        .then(({ body }) => {
          const entityCreate = body.find(a => a.action === 'entity.create');
          entityCreate.details.entity.uuid.should.equal('12345678-1234-4123-8234-123456789abc');
          entityCreate.details.entity.entityAvailable.should.equal(false);
        });
    }));

    it('should restrict restoring a Form that writes to a deleted dataset', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      // create a dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // delete the form
      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      // delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // purge the dataset
      await container.Datasets.purge(true, 1, 'people');

      // get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // try restoring the form, assert that it is not successful
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.23);
        });
    }));

    it('should restrict restoring a Form that writes to a soft deleted dataset', testService(async (service) => {
      const asAlice = await service.login('alice');

      // create a dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // delete the form
      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      // delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // try restoring the form, assert that it is not successful
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.23);
        });
    }));

    it('should restrict restoring a Form that is linked to a deleted dataset', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.consumeDatasets)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Delete the form
      await asAlice.delete('/v1/projects/1/forms/consumeDatasets')
        .expect(200);

      // Delete one of the datasets
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // Purge the dataset
      await container.Datasets.purge(true, 1, 'people');

      // Get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // Try restoring the form, assert that it is not successful
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.23);
        });
    }));

    it('should restrict restoring a Form that is both linked and writes to a deleted dataset', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      // Create the people dataset that createUpdateEntity form will both consume and write to
      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'people' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/people/properties')
        .send({ name: 'full_name' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/people/properties')
        .send({ name: 'age' })
        .expect(200);

      // Create form that both writes to and consumes the dataset
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.createUpdateEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Delete the form
      await asAlice.delete('/v1/projects/1/forms/createUpdateEntity')
        .expect(200);

      // Delete the dataset
      await asAlice.delete('/v1/projects/1/datasets/people')
        .expect(200);

      // Purge the dataset
      await container.Datasets.purge(true, 1, 'people');

      // Get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // Try restoring the form, assert that it is not successful
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.23);
        });
    }));

    it('should restrict restoring a Form that writes to a deleted property', testService(async (service) => {
      const asAlice = await service.login('alice');

      // Create dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Delete the form
      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      // Delete one of the properties that the form writes to
      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(200);

      // Get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // Try restoring the form, assert that it is not successful
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.23);
        });
    }));

    it('should allow restoring a Form that used a dataset if the dataset was not changed', testService(async (service) => {
      const asAlice = await service.login('alice');

      // Create dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // Delete the form
      await asAlice.delete('/v1/projects/1/forms/simpleEntity')
        .expect(200);

      // Get the deleted form's numeric ID
      const { body: deletedForms } = await asAlice.get('/v1/projects/1/forms?deleted=true')
        .expect(200);

      // Restore the form
      await asAlice.post(`/v1/projects/1/forms/${deletedForms[0].id}/restore`)
        .expect(200);
    }));
  });

  describe('api: DELETE /projects/:id/dataset/:name/properties/:propertyName', () => {
    it('should reject if a Form is writing to the property to be deleted', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const anotherEntityForm = testData.forms.simpleEntity
        .replace('id="simpleEntity"', 'id="simpleEntity2"');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(anotherEntityForm)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(409);
    }));

    it('should delete the property', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);
    }));

    it('should delete the property after property is unlinked', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(409);

      const formWithoutFirstName = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="2.0"')
        .replace('entities:saveto="first_name"', '');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(formWithoutFirstName)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(200);
    }));

    it('should reject if property has a value', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(409)
        .then(({ body }) => {
          body.code.should.equal(409.22);
          body.details.prerequisites.nonEmptyEntities.message.should.match(/non-empty/);
          body.details.prerequisites.nonEmptyEntities.details.entities.length.should.equal(1);
        });
    }));

    it('should delete property after entity property value is cleared', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(409);

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { height: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);
    }));

    it('should log the delete property action in the audits', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      await asAlice.get('/v1/audits?action=dataset')
        .expect(200)
        .then(({ body: audits }) => {
          audits[0].action.should.eql('dataset.update.property.delete');
          audits[0].details.should.eql({ properties: ['height'] });
        });
    }));

    it('should reject if user does not have rights to update dataset', testService(async service => {
      const asAlice = await service.login('alice');
      const asChelsea = await service.login('chelsea');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asChelsea.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(403);
    }));

    it('should not allow creation of entities with deleted properties', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { height: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789def',
          label: 'Another Tree',
          data: { height: '20m' }
        })
        .expect(400);
    }));

    it('should be able to recreate the property', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);
    }));

    it('should not return data of deleted property - entities.csv', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { height: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      const result = await asAlice.get('/v1/projects/1/datasets/trees/entities.csv')
        .expect(200)
        .then(r => r.text);

      result.should.not.match(/height/);
    }));

    it('should not return data of deleted property - single Entity endpoint', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { height: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc')
        .expect(200)
        .then(({ body }) => {
          body.currentVersion.data.should.not.have.property('height');
        });
    }));

    it('should not return data of deleted property in current version - versions endpoint', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'height' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { height: '10m' }
        })
        .expect(200);

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { height: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/height')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc/versions')
        .expect(200)
        .then(({ body }) => {
          body.find(v => v.current).data.should.not.have.property('height');
        });
    }));

    it('should not return data if geometry property is deleted', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'geometry' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { geometry: '1 2 3 0' } // ODK format: lat lon alt accuracy
        })
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities.geojson')
        .expect(200)
        .then(({ body }) => {
          body.features.length.should.equal(1);
          body.features[0].geometry.type.should.equal('Point');
          body.features[0].geometry.coordinates.should.eql([2, 1, 3]);
        });

      await asAlice.patch('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc?baseVersion=1')
        .send({ data: { geometry: '' } })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/geometry')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities.geojson')
        .expect(200)
        .then(({ body }) => {
          body.features.length.should.equal(0);
        });
    }));

    // Bug getodk/central#1769
    it('should not return duplicate features when geometry property has been soft-deleted and re-created', testService(async (service) => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/datasets')
        .send({ name: 'trees' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'geometry' })
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/trees/properties/geometry')
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/properties')
        .send({ name: 'geometry' })
        .expect(200);

      await asAlice.post('/v1/projects/1/datasets/trees/entities')
        .send({
          uuid: '12345678-1234-4123-8234-123456789abc',
          label: 'My Tree',
          data: { geometry: '11.434 45.545' }
        })
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/trees/entities.geojson')
        .expect(200)
        .then(({ body }) => {
          body.features.length.should.equal(1);
          body.features[0].geometry.coordinates.should.eql([45.545, 11.434]);
        });

      await asAlice.get('/v1/projects/1/datasets/trees/entities/12345678-1234-4123-8234-123456789abc/geojson')
        .expect(200)
        .then(({ body }) => {
          body.features.length.should.equal(1);
          body.features[0].geometry.coordinates.should.eql([45.545, 11.434]);
        });
    }));

    it('should be able to recreate the property via Form', testService(async service => {
      const asAlice = await service.login('alice');

      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      const formWithoutFirstName = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="2.0"')
        .replace('entities:saveto="first_name"', '');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(formWithoutFirstName)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(200);

      const formWithFirstName = testData.forms.simpleEntity
        .replace('orx:version="1.0"', 'orx:version="3.0"');

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(formWithFirstName)
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      await asAlice.get('/v1/projects/1/datasets/people')
        .expect(200)
        .then(({ body }) => {
          const propertyNames = body.properties.map(p => p.name);
          propertyNames.should.containEql('first_name');
        });
    }));

    it('should not have deleted property in the Entity created from the old Submission', testService(async (service, container) => {
      const asAlice = await service.login('alice');

      // create a dataset via Form
      await asAlice.post('/v1/projects/1/forms?publish=true')
        .send(testData.forms.simpleEntity)
        .set('Content-Type', 'application/xml')
        .expect(200);

      // update the form to remove one saveto (basically unlink a property)
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity
          .replace('orx:version="1.0"', 'orx:version="2.0"')
          .replace('entities:saveto="first_name"', ''))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      // delete the property
      await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
        .expect(200);

      // update the form to add back the saveto/property
      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
        .send(testData.forms.simpleEntity
          .replace('orx:version="1.0"', 'orx:version="3.0"'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      await asAlice.post('/v1/projects/1/forms/simpleEntity/draft/publish')
        .expect(200);

      // post a submission against the old form definition (version 2.0)
      await asAlice.post('/v1/projects/1/forms/simpleEntity/submissions')
        .send(testData.instances.simpleEntity.one.replace('version="1.0"', 'version="2.0"'))
        .set('Content-Type', 'application/xml')
        .expect(200);

      // exhaust the container
      await exhaust(container);

      // assert that entity is created
      await asAlice.get('/v1/projects/1/datasets/people/entities')
        .expect(200)
        .then(({ body }) => {
          body.length.should.equal(1);
        });

      // verify the entity doesn't have 'first_name'; we check DB directly because API filters out
      // data for deleted properties anyway.
      const dataset = await container.Datasets.get(1, 'people').then(o => o.get());
      const entity = await container.Entities.getById(dataset.id, '12345678-1234-4123-8234-123456789abc').then(o => o.get());
      entity.aux.currentVersion.data.should.not.have.property('first_name');
    }));
  });

  describe('dataset query module', () => {
    describe('getTargetDatasetsAndProperties', () => {
      it('should return empty array if form does not write to any datasets', testService(async (service, container) => {
        // simple form does not write to any dataset
        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simple');
        rows.should.eql([]);
      }));

      it('should return one dataset and its properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        rows.length.should.equal(2);
        rows.every(r => r.name === 'people').should.be.true();
        const propNames = rows.map(r => r.aux.properties.get().name);
        propNames.should.eql(['first_name', 'age']);
      }));

      it('should return only properties the form writes to, not all dataset properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create dataset with multiple properties
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'first_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'age' })
          .expect(200);

        // extra property
        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'last_name' })
          .expect(200);

        // simpleEntity form writes to first_name and age (not last_name)
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        rows.length.should.equal(2);
        const propNames = rows.map(r => r.aux.properties.get().name);
        propNames.should.eql(['first_name', 'age']);
      }));

      it('should return datasets and property info for the draft version as well', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create form as draft (not published)
        await asAlice.post('/v1/projects/1/forms')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // simpleEntity writes to two properties: first_name and age
        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        rows.length.should.equal(2);
        rows.every(r => r.name === 'people').should.be.true();
        const propNames = rows.map(r => r.aux.properties.get().name).sort();
        propNames.should.eql(['age', 'first_name']);
      }));

      it('should return dataset even when there are no properties written to', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Form that creates entities but doesn't write to any properties
        const formWithoutProps = `<?xml version="1.0"?>
          <h:html xmlns="http://www.w3.org/2002/xforms" xmlns:h="http://www.w3.org/1999/xhtml" xmlns:jr="http://openrosa.org/javarosa" xmlns:entities="http://www.opendatakit.org/xforms/entities" xmlns:orx="http://openrosa.org/xforms">
            <h:head>
              <model entities:entities-version="2024.1.0">
                <instance>
                  <data id="noProps" orx:version="1.0">
                    <name/>
                    <meta>
                      <entity dataset="things" id="" create="">
                        <label/>
                      </entity>
                    </meta>
                  </data>
                </instance>
              </model>
            </h:head>
          </h:html>`;

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(formWithoutProps)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'noProps');
        rows.length.should.equal(1);
        rows[0].name.should.equal('things');
        rows[0].aux.properties.isDefined().should.be.false();
      }));

      it('should return same dataset and properties when published and draft form write to same dataset', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Publish a form that writes to 'people' dataset
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Create a draft of the same form that also writes to 'people' dataset
        const draftForm = testData.forms.simpleEntity
          .replace('orx:version="1.0"', 'orx:version="2.0"');

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .send(draftForm)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        // Should return properties from both published and draft (same dataset)
        rows.length.should.equal(2);
        rows.every(r => r.name === 'people').should.be.true();
        const propNames = rows.map(r => r.aux.properties.get().name).sort();
        propNames.should.eql(['age', 'first_name']);
      }));

      it('should return datasets from both published and draft when they write to different datasets', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Publish a form that writes to 'people' dataset
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Create a draft that writes to a different dataset ('trees')
        const draftForm = testData.forms.simpleEntity
          .replace('orx:version="1.0"', 'orx:version="2.0"')
          .replace('dataset="people"', 'dataset="trees"')
          .replace('entities:saveto="first_name"', 'entities:saveto="species"')
          .replace('entities:saveto="age"', 'entities:saveto="circumference"');

        await asAlice.post('/v1/projects/1/forms/simpleEntity/draft')
          .send(draftForm)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        // Should return properties from both datasets
        const datasetNames = [...new Set(rows.map(r => r.name))].sort();
        datasetNames.should.eql(['people', 'trees']);

        const peopleProps = rows.filter(r => r.name === 'people').map(r => r.aux.properties.get().name).sort();
        peopleProps.should.eql(['age', 'first_name']);

        const treesProps = rows.filter(r => r.name === 'trees').map(r => r.aux.properties.get().name).sort();
        treesProps.should.eql(['circumference', 'species']);

        // abondon the draft
        await asAlice.delete('/v1/projects/1/forms/simpleEntity/draft')
          .expect(200);

        const rowsUpdated = await container.Datasets.getTargetDatasetsAndProperties(1, 'simpleEntity');
        rowsUpdated.every(r => r.name === 'people').should.be.true();
        rowsUpdated.map(r => r.aux.properties.get().name).sort().should.eql(['age', 'first_name']);
      }));

      it('should return multiple datasets from both published and draft', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.createUpdateMultipleEntities)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const draftForm = testData.forms.createUpdateMultipleEntities
          .replace('orx:version="1.0"', 'orx:version="2.0"')
          .replace('dataset="people"', 'dataset="animals"')
          .replace('dataset="trees"', 'dataset="birds"');

        await asAlice.post('/v1/projects/1/forms/createUpdateMultipleEntities/draft')
          .send(draftForm)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getTargetDatasetsAndProperties(1, 'createUpdateMultipleEntities');
        const datasetNames = [...new Set(rows.map(r => r.name))].sort();
        datasetNames.should.eql(['animals', 'birds', 'people', 'trees']);

        const peopleProps = rows.filter(r => r.name === 'people').map(r => r.aux.properties.get().name).sort();
        peopleProps.should.eql(['age', 'full_name']);

        const treesProps = rows.filter(r => r.name === 'trees').map(r => r.aux.properties.get().name).sort();
        treesProps.should.eql(['circumference_cm', 'species']);

        const animalsProps = rows.filter(r => r.name === 'animals').map(r => r.aux.properties.get().name).sort();
        animalsProps.should.eql(['age', 'full_name']);

        const birdsProps = rows.filter(r => r.name === 'birds').map(r => r.aux.properties.get().name).sort();
        birdsProps.should.eql(['circumference_cm', 'species']);

        // // abondon the draft
        await asAlice.delete('/v1/projects/1/forms/createUpdateMultipleEntities/draft')
          .expect(200);

        const rowsUpdated = await container.Datasets.getTargetDatasetsAndProperties(1, 'createUpdateMultipleEntities');
        const datasetNamesUpdated = [...new Set(rowsUpdated.map(r => r.name))].sort();
        datasetNamesUpdated.should.eql(['people', 'trees']);

        const peopleProps2 = rowsUpdated.filter(r => r.name === 'people').map(r => r.aux.properties.get().name).sort();
        peopleProps2.should.eql(['age', 'full_name']);

        const treesProps2 = rowsUpdated.filter(r => r.name === 'trees').map(r => r.aux.properties.get().name).sort();
        treesProps2.should.eql(['circumference_cm', 'species']);
      }));
    });

    describe('getLinkedDatasets', () => {
      it('should return empty array if form is not using dataset as attachment', testService(async (service, container) => {
        const rows = await container.Datasets.getLinkedDatasets(1, 'simple');
        rows.should.eql([]);
      }));

      it('should return one dataset and all of its properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create dataset with properties
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'goodone' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/goodone/properties')
          .send({ name: 'first_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/goodone/properties')
          .send({ name: 'last_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.withAttachments)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getLinkedDatasets(1, 'withAttachments');
        rows.length.should.equal(2);
        rows.filter(r => r.name === 'goodone').length.should.equal(2);
        rows.map(r => r.aux.properties.get().name).should.eql(['first_name', 'last_name']);
      }));

      it('should return multiple datasets and all of their properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create two datasets with properties
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'fullname' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'location' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getLinkedDatasets(1, 'consumeDatasets');
        const datasetNames = [...new Set(rows.map(r => r.name))];
        datasetNames.should.containDeep(['people', 'trees']);
      }));

      it('should return one dataset and 0 properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'goodone' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.withAttachments)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const rows = await container.Datasets.getLinkedDatasets(1, 'withAttachments');
        rows.length.should.equal(1);
        rows.filter(r => r.name === 'goodone').length.should.equal(1);
        rows.filter(r => r.aux.properties.isDefined()).length.should.eql(0);
      }));

      it('should not return deleted properties', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create dataset with properties
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'first_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'last_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        // Delete one property
        await asAlice.delete('/v1/projects/1/datasets/people/properties/first_name')
          .expect(200);

        const rows = await container.Datasets.getLinkedDatasets(1, 'consumeDatasets');
        const datasetNames = rows.map(r => r.name);
        datasetNames.should.eql(['people', 'trees']);
        const propertyNames = rows
          .filter(r => r.name === 'people')
          .map(r => r.aux.properties.get().name);
        propertyNames.should.eql(['last_name']);
      }));
    });

    describe('getRelatedDatasetsOfForm', () => {
      it('should return target dataset for a form that only writes to a dataset', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // simpleEntity form writes to the 'people' dataset with properties first_name and age
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.simpleEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await container.Datasets.getRelatedDatasetsOfForm(1, 'simpleEntity');

        // Should have target datasets (writes to) but no linked datasets (consumes)
        result.targetDatasets.length.should.equal(1);
        result.targetDatasets[0].name.should.equal('people');
        result.targetDatasets[0].properties.map(p => p.name).should.eql(['first_name', 'age']);

        result.linkedDatasets.should.eql([]);
      }));

      it('should return linked datasets for a form that only consumes datasets', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create datasets with properties that consumeDatasets form will consume
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'fullname' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'age' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'trees' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/trees/properties')
          .send({ name: 'species' })
          .expect(200);

        // consumeDatasets form consumes people and trees datasets but doesn't write to any
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.consumeDatasets)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await container.Datasets.getRelatedDatasetsOfForm(1, 'consumeDatasets');

        // Should have linked datasets (consumes) but no target datasets (writes to)
        result.targetDatasets.should.eql([]);

        result.linkedDatasets.length.should.equal(2);
        const linkedNames = result.linkedDatasets.map(d => d.name).sort();
        linkedNames.should.eql(['people', 'trees']);
        result.linkedDatasets.find(r => r.name === 'people').properties.map(p => p.name).should.eql(['fullname', 'age']);
        result.linkedDatasets.find(r => r.name === 'trees').properties.map(p => p.name).should.eql(['species']);
      }));

      it('should return both target and linked datasets for a form that writes and consumes', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        // Create the people dataset first so the form can consume it
        await asAlice.post('/v1/projects/1/datasets')
          .send({ name: 'people' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'full_name' })
          .expect(200);

        await asAlice.post('/v1/projects/1/datasets/people/properties')
          .send({ name: 'age' })
          .expect(200);

        // createUpdateEntity form both writes to and consumes the people dataset
        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.createUpdateEntity)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const result = await container.Datasets.getRelatedDatasetsOfForm(1, 'createUpdateEntity');

        // Should have both target datasets (writes to) and linked datasets (consumes)
        result.targetDatasets.length.should.equal(1);
        result.targetDatasets[0].name.should.equal('people');
        result.targetDatasets[0].properties.map(p => p.name).sort().should.eql(['age', 'full_name']);

        result.linkedDatasets.length.should.equal(1);
        result.linkedDatasets[0].name.should.equal('people');
        result.linkedDatasets[0].properties.map(p => p.name).sort().should.eql(['age', 'full_name']);
      }));

      it('should return multiple datasets from both published and draft', testService(async (service, container) => {
        const asAlice = await service.login('alice');

        await asAlice.post('/v1/projects/1/forms?publish=true')
          .send(testData.forms.createUpdateMultipleEntities)
          .set('Content-Type', 'application/xml')
          .expect(200);

        const { targetDatasets, linkedDatasets } = await container.Datasets.getRelatedDatasetsOfForm(1, 'createUpdateMultipleEntities');
        targetDatasets.map(d => d.name).sort().should.eql(['people', 'trees']);
        targetDatasets.find(d => d.name === 'people').properties.map(p => p.name).sort().should.eql(['age', 'full_name']);
        targetDatasets.find(d => d.name === 'trees').properties.map(p => p.name).sort().should.eql(['circumference_cm', 'species']);

        linkedDatasets.map(d => d.name).sort().should.eql(['people', 'trees']);
        linkedDatasets.find(d => d.name === 'people').properties.map(p => p.name).sort().should.eql(['age', 'full_name']);
        linkedDatasets.find(d => d.name === 'trees').properties.map(p => p.name).sort().should.eql(['circumference_cm', 'species']);
      }));
    });
  });
});
