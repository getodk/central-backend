// Copyright 2017 ODK Central Developers
// See the NOTICE file at the top-level directory of this distribution and at
// https://github.com/getodk/central-backend/blob/master/NOTICE.
// This file is part of ODK Central. It is subject to the license terms in
// the LICENSE file found in the top-level directory of this distribution and at
// https://www.apache.org/licenses/LICENSE-2.0. No part of ODK Central,
// including this file, may be copied, modified, propagated, or distributed
// except according to the terms contained in the LICENSE file.

const { always, identity } = require('ramda');
const multer = require('multer');
const sanitize = require('sanitize-filename');
const { Blob, Form, Submission } = require('../model/frames');
const { ensureDef } = require('../model/frame');
const { createdMessage } = require('../formats/openrosa');
const { getOrNotFound, getOrReject, rejectIf, reject } = require('../util/promise');
const { QueryOptions } = require('../util/db');
const { success, xml, isFalse, isTrue, contentDisposition, redirect, withEtag, convertToSubmissionVersion } = require('../util/http');
const { blobResponse, defaultMimetypeFor } = require('../util/blob');
const Problem = require('../util/problem');
const { streamBriefcaseCsvs } = require('../data/briefcase');
const { streamAttachments } = require('../data/attachments');
const { streamClientAudits } = require('../data/client-audits');
const { diffSubmissions } = require('../data/submission');
const { resolve } = require('../util/promise');
const { isBlank, noargs } = require('../util/util');
const { zipStreamFromParts } = require('../util/zip');

const XML_SUBMISSION_FILE = 'xml_submission_file';
const ODK_CLIENT = 'odk-client';

// multipart things:
const multipart = multer({ storage: multer.memoryStorage() });
// The following errors bubble up through multer from busboy, and are generic Error objects:
const busboyErrors = [
  'Malformed content type',
  'Malformed part header',
  'Malformed urlencoded form',
  'Missing Content-Type',
  'Multipart: Boundary not found',
  'Unexpected end of file',
  'Unexpected end of form',
];
const multipartErrorHandler = (err, req, res, next) => {
  if (busboyErrors.includes(err.message)) {
    next(Problem.user.multipartParsingFailed(err.message));
  } else if (err.message.startsWith('Unsupported content type: ')) {
    next(Problem.user.multipartParsingFailed('Unsupported content type.'));
  } else {
    next(err);
  }
};

// formbody things:
const express = require('express');
const formParser = express.urlencoded({ extended: false });

// util funcs for openRosaSubmission below, mostly just moving baked logic/data off for perf.
const missingXmlProblem = Problem.user.missingMultipartField({ field: XML_SUBMISSION_FILE });
const findMultipart = (files) => {
  if (files == null) throw missingXmlProblem;
  for (let i = 0; i < files.length; i += 1)
    if (files[i].fieldname === XML_SUBMISSION_FILE)
      return files[i];
  throw missingXmlProblem;
};
const forceAuthFailed = Problem.translate(Problem.user.insufficientRights, Problem.user.authenticationFailed);

// Creates a new submission (not a submission edit) along with its attachments.
const createSubmission = async ({ Forms, Submissions, SubmissionAttachments }, { query, headers, userAgent }, form, partial, files = []) => {
  // Check whether `form` is accepting new submissions. New submissions are
  // always accepted to a form draft regardless of form state.
  if (form.state === 'closed' && !form.isCurrentDraft())
    return reject(Problem.user.notAcceptingSubmissions());

  const submission = await Submissions.createNew(partial, form, query.deviceID, userAgent, headers[ODK_CLIENT]);
  const binaryFields = await Forms.getBinaryFields(form.def.id);
  await SubmissionAttachments.create(submission, form, binaryFields, files);
  return submission;
};

module.exports = (service, endpoint, anonymousEndpoint) => {

  ////////////////////////////////////////////////////////////////////////////////
  // SUBMISSIONS (OPENROSA)

  const openRosaSubmission = (path, _endpoint, draft, getForm) => {
    // Nonstandard REST; OpenRosa-specific API.
    // This bit of silliness is to address the fact that the OpenRosa standards
    // specification requires the presence of a HEAD /submission endpoint, but
    // does not specify the presence of GET /submission. in order to fulfill that
    // spec without violating the HTTP spec, we have to populate GET /submission
    // with something silly. Unfortunately, because the OpenRosa spec also requires
    // the HEAD request to return with a 204 response code, which indicates that
    // there is no body content, and the HTTP spec requires that HEAD should
    // return exactly what GET would, just without a response body, the only thing
    // we can possibly respond with in either case is no body and a 204 code.
    service.get(path, _endpoint.openRosa(({ Projects }, { params }) =>
      Projects.getById(params.projectId)
        .then(getOrNotFound)
        .then(always({ code: 204, body: '' }))));

    // Temporary solution to https://github.com/expressjs/multer/issues/1104
    // Multer uses latin1 encoding for filename and fieldname
    const multerUtf = (request, _, next) => {
      request.files = request.files?.map(f => {
        if (f.fieldname === XML_SUBMISSION_FILE) return f;
        return {
          ...f,
          originalname: Buffer.from(f.originalname, 'latin1').toString('utf8'),
          fieldname: Buffer.from(f.fieldname, 'latin1').toString('utf8')
        };
      });
      next();
    };

    // Nonstandard REST; OpenRosa-specific API.
    service.post(path, multipart.any(), multerUtf, multipartErrorHandler, _endpoint.openRosa((container, context) => {
      const { Forms, Submissions, SubmissionAttachments } = container;
      const { params, files, auth, query, userAgent, headers } = context;
      return Submission.fromXml(findMultipart(files).buffer)
        .then((partial) => getForm(auth, params, partial.xmlFormId, Forms, partial.def.version)
          .catch(forceAuthFailed)
          .then((form) => {
            const deprecatedId = partial.deprecatedId.orNull();
            return (deprecatedId != null)
              // ((found a deprecatedId))
              ? Submissions.getAnyDefByFormAndInstanceId(form.id, deprecatedId, draft)
                .then(getOrReject(Problem.user.deprecatedIdNotFound({ deprecatedId })))
                .then((deprecated) => ((deprecated.current !== true)
                  // (even if deprecated is not current, if it is still n-1 we should allow upsert on it.
                  // so, we get the instanceId referenced as the usurping id and see if /that/ is current.)
                  ? Submissions.getAnyDefByFormAndInstanceId(form.id, partial.instanceId, draft)
                    .then((maybeUsurper) => {
                      const usurper = maybeUsurper.orNull();
                      if ((usurper == null) || (usurper.current !== true))
                        throw Problem.user.deprecatingOldSubmission({ deprecatedId });
                      // EDITED SUBMISSION ATTACHMENT UPSERT REQUEST: check safety then do that.
                      if (Buffer.compare(Buffer.from(partial.xml), Buffer.from(usurper.xml)) !== 0)
                        throw Problem.user.xmlConflict();
                      return SubmissionAttachments.upsert(partial, form, usurper, files);
                    })
                  // SUBMISSION EDIT REQUEST: find the now-deprecated submission and supplant it.
                  : Promise.all([
                    Submissions.createVersion(partial, deprecated, form, query.deviceID, userAgent, headers[ODK_CLIENT]),
                    Forms.getBinaryFields(form.def.id),
                    SubmissionAttachments.getForFormAndInstanceId(form.id, deprecatedId, draft)
                  ]).then(([ saved, binaryFields, deprecatedAtts ]) =>
                    SubmissionAttachments.create(saved.aux.currentVersion.with({ def: saved.aux.currentVersion }), form, binaryFields, files, deprecatedAtts))))

              // ((no deprecatedId given))
              : Submissions.getAnyDefByFormAndInstanceId(form.id, partial.instanceId, draft)
                .then((maybeExtant) => {
                  const extant = maybeExtant.orNull();
                  if (extant != null) {
                    // ATTACHMENT UPSERT REQUEST: check safety and add attachments to the extant def.
                    if (extant.current !== true) throw Problem.user.deprecatingOldSubmission({ instanceId: partial.instanceId });
                    if (Buffer.compare(Buffer.from(partial.xml), Buffer.from(extant.xml)) !== 0) throw Problem.user.xmlConflict();
                    return SubmissionAttachments.upsert(partial, form, extant, files);
                  }
                  // NEW SUBMISSION REQUEST: create a new submission and attachments.
                  return createSubmission(container, context, form, partial, files)
                    // This is only true when submission is soft deleted, if it is hard deleted then there will no error
                    // and if it is not deleted then `extant` will be not null and this block will not execute.
                    .catch(Problem.translate(Problem.user.uniquenessViolation, noargs(Problem.user.duplicateSubmission)));
                });
          })
          .then(always(createdMessage({ message: 'full submission upload was successful!' }))));
    }));
  };

  // default per-project submission path:
  openRosaSubmission('/projects/:projectId/submission', endpoint, false, (auth, { projectId }, xmlFormId, Forms, version) =>
    Forms.getByProjectAndXmlFormId(projectId, xmlFormId, version)
      .then(getOrNotFound)
      // This replaces ensureDef(form). If the form was found with the project ID and form ID
      // constraints but the def was not found, that suggest the problem was with the version.
      .then(rejectIf(((form) => (form.def.id == null)), () => Problem.user.formVersionNotFound({ formVersion: version })))
      .then((form) => auth.canOrReject('submission.create', form)));

  // draft-testing submission path:
  // TODO: do we even bother maintaining this?
  openRosaSubmission('/projects/:projectId/forms/:xmlFormId/draft/submission', endpoint, true, (auth, params, xmlFormId, Forms) => {
    if (params.xmlFormId !== xmlFormId)
      return reject(Problem.user.unexpectedValue({ field: 'form id', value: xmlFormId, reason: 'did not match the form ID in the URL' }));

    return Forms.getByProjectAndXmlFormId(params.projectId, xmlFormId, Form.DraftVersion)
      .then(getOrNotFound)
      .then(ensureDef)
      .then((form) => auth.canOrReject('submission.create', form));
  });

  // token-based draft-testing submission path:
  openRosaSubmission('/test/:key/projects/:projectId/forms/:xmlFormId/draft/submission', anonymousEndpoint, true, (_, params, xmlFormId, Forms) => {
    if (params.xmlFormId !== xmlFormId)
      return reject(Problem.user.unexpectedValue({ field: 'form id', value: xmlFormId, reason: 'did not match the form ID in the URL' }));

    return Forms.getByProjectAndXmlFormId(params.projectId, xmlFormId, Form.DraftVersion)
      .then(getOrNotFound)
      .then(ensureDef)
      .then(rejectIf(
        ((form) => (params.key !== form.def.draftToken) || isBlank(form.def.draftToken)),
        () => Problem.user.notFound()
      ));
  });


  ////////////////////////////////////////////////////////////////////////////////
  // SUBMISSIONS (STANDARD REST)

  // The remaining endpoints follow a more-standard REST subresource route pattern.
  // This first one performs the operation as the above. the rest are genericized
  // and repeated for draft/nondraft.

  const restSubmission = (base, draft, getForm) => {
    service.post(`${base}/submissions`, endpoint((container, context, request) => {
      const { Forms } = container;
      const { params, auth } = context;
      return Submission.fromXml(request)
        .then((partial) => getForm(params, Forms, partial.def.version)
          .then((form) => auth.canOrReject('submission.create', form))
          .then((form) => {
            if (partial.xmlFormId !== params.xmlFormId)
              return reject(Problem.user.unexpectedValue({ field: 'form id', value: partial.xmlFormId, reason: 'did not match the form ID in the URL' }));

            return createSubmission(container, context, form, partial);
          }));
    }));

    service.put(`${base}/submissions/:instanceId`, endpoint(({ Forms, Submissions, SubmissionAttachments }, { params, auth, query, userAgent, headers }, request) =>
      Submission.fromXml(request).then((partial) => {
        if (partial.xmlFormId !== params.xmlFormId)
          return reject(Problem.user.unexpectedValue({ field: 'form id', value: partial.xmlFormId, reason: 'did not match the form ID in the URL' }));
        const deprecatedId = partial.deprecatedId.orElseGet(() => { throw Problem.user.expectedDeprecation(); });
        return Promise.all([
          // TODO/PERF: a bespoke query here could save some round-trips
          Submissions.getCurrentDefColsByIds(['instanceId', 'submissionId'], params.projectId, params.xmlFormId, params.instanceId, draft)
            .then(getOrNotFound)
            .then(rejectIf(((current) => current.instanceId !== deprecatedId),
              () => Problem.user.deprecatingOldSubmission(({ deprecatedId })))),
          getForm(params, Forms, partial.def.version)
            .then((form) => auth.canOrReject('submission.create', form)),
          Submissions.getByIds(params.projectId, params.xmlFormId, params.instanceId, draft)
            .then(getOrNotFound) // this request exists just to check existence and fail the whole request.
        ])
          .then(([ deprecated, form ]) => Promise.all([
            Submissions.createVersion(partial, deprecated, form, query.deviceID, userAgent, headers[ODK_CLIENT]),
            Forms.getBinaryFields(form.def.id),
            SubmissionAttachments.getForFormAndInstanceId(form.id, deprecatedId, draft),
          ])
            .then(([ submission, binaryFields, deprecatedAtt ]) =>
              SubmissionAttachments.create(submission.aux.currentVersion.with({ def: submission.aux.currentVersion }), form, binaryFields, undefined, deprecatedAtt)
                .then(always(submission))));
      })));
  };

  restSubmission('/projects/:projectId/forms/:xmlFormId', false, ({ projectId, xmlFormId }, Forms, version) =>
    Forms.getByProjectAndXmlFormId(projectId, xmlFormId, version) // TODO: okay so this is exactly the same as the func above..
      .then(getOrNotFound)
      // This replaces ensureDef(form). If the form was found with the project ID and form ID
      // constraints but the def was not found, that suggest the problem was with the version.
      .then(rejectIf(((form) => (form.def.id == null)), () => Problem.user.formVersionNotFound({ formVersion: version }))));

  restSubmission('/projects/:projectId/forms/:xmlFormId/draft', true, ({ projectId, xmlFormId }, Forms) =>
    Forms.getByProjectAndXmlFormId(projectId, xmlFormId, Form.DraftVersion)
      .then(getOrNotFound)
      .then(ensureDef));

  const checkFormToken = (token) => rejectIf(
    ((form) => (form.def.draftToken !== token) || isBlank(form.def.draftToken)),
    noargs(Problem.user.notFound)
  );

  // Create Submission using draftToken
  service.post(`/test/:key/projects/:projectId/forms/:xmlFormId/draft/submissions`, anonymousEndpoint((container, context, request) => {
    const { Forms } = container;
    const { params } = context;
    return Submission.fromXml(request)
      .then((partial) => Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.DraftVersion)
        .then(getOrNotFound)
        .then(ensureDef)
        .then(checkFormToken(params.key))
        .then((form) => {
          if (partial.xmlFormId !== params.xmlFormId)
            return reject(Problem.user.unexpectedValue({ field: 'form id', value: partial.xmlFormId, reason: 'did not match the form ID in the URL' }));

          return createSubmission(container, context, form, partial);
        }));
  }));

  ////////////////////////////////////////////////////////////////////////////////
  // SUBMISSION EDIT / UPDATE

  service.get('/projects/:projectId/forms/:xmlFormId/submissions/:instanceId/edit', endpoint(({ Forms, Submissions, SubmissionAttachments, enketo, env }, { params, auth }) =>
    Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.WithoutDef)
      .then(getOrNotFound)
      .then(auth.canOrReject('submission.update'))
      // we could theoretically wire up the pushFormToEnketo routine here, under a manual
      // transaction. but it doesn't feel like this case is likely to ever be hit. so just
      // reject if we haven't pushed to enketo for .. some probably bad unrelated reason.
      .then(rejectIf(((form) => form.enketoId == null), noargs(Problem.user.enketoNotReady)))
      .then(rejectIf(((form) => form.state !== 'open'), noargs(Problem.user.editingClosingOrClosed)))
      .then((form) => Submissions.getCurrentDefByIds(params.projectId, params.xmlFormId, params.instanceId, false)
        .then(getOrNotFound)
        .then((def) => SubmissionAttachments.getCurrentForSubmissionId(form.id, def.submissionId, false)
          .then((attachments) => (form.webformsEnabled ? `${env.domain}/projects/${form.projectId}/forms/${form.xmlFormId}/submissions/${params.instanceId}/edit` : enketo.edit(
            `${env.domain}/v1/projects/${form.projectId}`,
            env.domain, form, params.instanceId, def, attachments, auth.session.map((s) => s.token).orNull()
          ))))
        .then(redirect(302)))));

  service.patch('/projects/:projectId/forms/:xmlFormId/submissions/:instanceId', endpoint(({ Forms, Submissions }, { params, auth, body }) =>
    Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.PublishedVersion)
      .then(getOrNotFound)
      .then(auth.canOrReject('submission.update'))
      .then((form) => Submissions.getByIdsWithDef(params.projectId, params.xmlFormId, params.instanceId, false)
        .then(getOrNotFound)
        .then((submission) => Submissions.update(form, submission, Submission.fromApi(body))))));

  service.delete('/projects/:projectId/forms/:xmlFormId/submissions/:instanceId', endpoint(async ({ Forms, Submissions }, { params, auth }) => {
    const form = await Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.WithoutDef).then(getOrNotFound);
    await auth.canOrReject('submission.delete', form);
    const submission = await Submissions.getByIdsWithDef(params.projectId, params.xmlFormId, params.instanceId, false).then(getOrNotFound);
    await Submissions.del(submission, form);
    return success();
  }));

  service.post('/projects/:projectId/forms/:xmlFormId/submissions/bulk-delete', endpoint(async ({ Forms, Submissions }, { params, auth, body }) => {
    const form = await Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.WithoutDef).then(getOrNotFound);

    await auth.canOrReject('submission.delete', form);

    const { instanceIds } = body;

    const deletedInstanceIds = await Submissions.deleteByInstanceIds(instanceIds, form);

    return { count: deletedInstanceIds.length };
  }));

  service.post('/projects/:projectId/forms/:xmlFormId/submissions/bulk-restore', endpoint(async ({ Forms, Submissions }, { params, auth, body }) => {
    const form = await Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.WithoutDef).then(getOrNotFound);

    await auth.canOrReject('submission.restore', form);

    const { instanceIds } = body;

    const restoredInstanceIds = await Submissions.restoreByInstanceIds(instanceIds, form);

    return { count: restoredInstanceIds.length };
  }));

  service.post('/projects/:projectId/forms/:xmlFormId/submissions/:instanceId/restore', endpoint(async ({ Forms, Submissions }, { params, auth }) => {
    const form = await Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.WithoutDef).then(getOrNotFound);
    await auth.canOrReject('submission.restore', form);
    const submission = await Submissions.getDeleted(params.projectId, form.id, params.instanceId).then(getOrNotFound);
    await Submissions.restore(submission, form);
    return success();
  }));

  const dataOutputs = (base, draft, getForm) => {

    ////////////////////////////////////////
    // CSVZIP EXPORT
    // TODO: as always, a lil repetitive. but it sure seems like a total nightmare
    // to merge these pieces of code?

    const fullzip = async ({ Audits, ClientAudits, Keys, Forms, SubmissionAttachments, Submissions },
      auth, params, query, passphrases, response) => {
      const form = await getForm(params, Forms).then((theForm) => auth.canOrReject('submission.read', theForm));
      const options = QueryOptions.fromSubmissionCsvRequest(query);
      const submissionsEtag = await Submissions.getODataSelectionEtag(form.id, draft, options);

      const generateBody = () =>
        // we fetch and validate our passphrases first, so that we don't leave
        // hanging query streams we have to clean up in case of a bad passphrase.
        Keys.getDecryptor(passphrases)
          .then((decryptor) => {
            const keys = Object.keys(passphrases);
            return Promise.all([
              (options.deletedFields === true) ? Forms.getMergedFields(form.id) : Forms.getFields(form.def.id),
              Submissions.streamForExport(form.id, draft, keys, options),
              (options.splitSelectMultiples !== true) ? null : Submissions.getSelectMultipleValuesForExport(form.id, draft, options),
              SubmissionAttachments.streamForExport(form.id, draft, keys, options),
              ClientAudits.streamForExport(form.id, draft, keys, options),
              draft ? null : Audits.log(auth.actor, 'form.submission.export', form)
            ]).then(([fields, rows, selectValues, attachments, clientAudits]) => {
              const filename = sanitize(form.xmlFormId);
              response.set('Content-Disposition', contentDisposition(`${filename}.zip`));
              response.set('Content-Type', 'application/zip');
              return zipStreamFromParts(
                // TODO: not 100% sure that these streams close right on crash.
                streamBriefcaseCsvs(rows, fields, form.xmlFormId, selectValues, decryptor, false, options),
                streamAttachments(attachments, decryptor),
                streamClientAudits(clientAudits, form, decryptor)
              );
            });
          });

      return withEtag(submissionsEtag, generateBody, true);
    };

    const csv = async ({ Audits, Keys, Forms, Submissions },
      auth, params, query, passphrases, response, rootOnly) => {
      const form = await getForm(params, Forms).then(foundForm => auth.canOrReject('submission.read', foundForm));
      const options = QueryOptions.fromSubmissionCsvRequest(query);
      const submissionsEtag = await Submissions.getSelectionEtag(form.id, draft, options.filter);

      const generateResponse = () => Promise.all([
        (options.deletedFields === true) ? Forms.getMergedFields(form.id) : Forms.getFields(form.def.id),
        Submissions.streamForExport(form.id, draft, Object.keys(passphrases), options),
        (options.splitSelectMultiples !== true) ? null : Submissions.getSelectMultipleValuesForExport(form.id, draft, options),
        Keys.getDecryptor(passphrases),
        draft ? null : Audits.log(auth.actor, 'form.submission.export', form)
      ])
        .then(([fields, rows, selectValues, decryptor]) => {
          const filename = sanitize(form.xmlFormId);
          const extension = (rootOnly === true) ? 'csv' : 'csv.zip';
          response.set('Content-Disposition', contentDisposition(`${filename}.${extension}`));
          response.set('Content-Type', (rootOnly === true) ? 'text/csv' : 'application/zip');
          const envelope = (rootOnly === true) ? identity : zipStreamFromParts;
          return envelope(streamBriefcaseCsvs(rows, fields, form.xmlFormId, selectValues, decryptor, rootOnly, options));
        });

      return withEtag(submissionsEtag, generateResponse, true);
    };

    // little utility to take nonintegers out of the queryblob, so we only have passphrases.
    const getPassphrases = (query) => {
      const result = {};
      for (const key of Object.keys(query)) if (/^\d+$/.test(key)) result[key] = query[key];
      return result;
    };

    // now we set up three actual endpoints. the first block handles both zipfile versions:
    // with and without media attachments. the second block handles the plain csv output.
    const select = (query) => (isFalse(query.attachments) ? csv : fullzip);
    service.get(`${base}.csv.zip`, endpoint((container, { params, auth, query }, _, response) =>
      select(query)(container, auth, params, query, getPassphrases(query), response)));
    service.post(`${base}.csv.zip`, formParser, endpoint((container, { params, auth, body, query }, _, response) =>
      select(query)(container, auth, params, query, getPassphrases(body), response)));

    service.get(`${base}.csv`, endpoint((container, { params, auth, query }, _, response) =>
      csv(container, auth, params, query, getPassphrases(query), response, true)));
    service.post(`${base}.csv`, formParser, endpoint((container, { params, auth, body, query }, _, response) =>
      csv(container, auth, params, query, getPassphrases(body), response, true)));

    // CSVZIP EXPORT
    ////////////////////////////////////////

    service.get(base, endpoint(async ({ Forms, Submissions }, { params, auth, queryOptions }) => {
      const form = await getForm(params, Forms).then((theForm) => auth.canOrReject('submission.list', theForm));
      const odataDeletedFilter = isTrue(queryOptions.argData.deleted) ? 'not __system/deletedAt eq null' : '__system/deletedAt eq null';
      const submissionsEtag = await Submissions.getSelectionEtag(form.id, draft, odataDeletedFilter, Number.parseInt(queryOptions.argData.limit, 10) || null, Number.parseInt(queryOptions.argData.offset, 10) || null);
      const generateBody = () => Submissions.getAllForFormByIds(params.projectId, form.xmlFormId, draft, queryOptions);
      return withEtag(submissionsEtag, generateBody, true);
    }));

    service.get(`${base}/keys`, endpoint(({ Keys, Forms }, { params, auth }) =>
      getForm(params, Forms)
        .then((form) => auth.canOrReject('submission.read', form))
        .then((form) => Keys.getActiveByFormId(form.id, draft))));

    service.get(`${base}/submitters`, endpoint(({ Forms }, { params, auth }) =>
      getForm(params, Forms)
        .then((form) => auth.canOrReject('submission.read', form))
        .then((form) => Forms.getAllSubmitters(form.id))));

    service.get(`${base}/:instanceId/audits`, endpoint(({ Audits, Forms, Submissions }, { params, auth, queryOptions }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read')) // TODO: this could be split to audit.read on form
        .then(() => Submissions.getByIds(params.projectId, params.xmlFormId, params.instanceId, draft))
        .then(getOrNotFound)
        .then((submission) => Audits.getBySubmissionId(submission.id, queryOptions))));

    // if we match the logical id, we stick around. otherwise we redirect.
    const getOrRedirect = (Forms, Submissions, { params, auth, originalUrl, queryOptions }) =>
      Promise.all([
        getForm(params, Forms),
        Submissions.getByIds(params.projectId, params.xmlFormId, params.instanceId, draft, queryOptions)
      ])
        .then(([ form, maybeSub ]) => Promise.all([
          auth.canOrReject('submission.read', form),
          maybeSub.map(resolve).orElseGet(() =>
            Submissions.getRootForInstanceId(form.id, params.instanceId, draft)
              .then(getOrNotFound)
              .then((rootId) => {
                redirect(convertToSubmissionVersion(originalUrl, params.instanceId, rootId));
              }))
        ]));

    service.get(`${base}/:instanceId.xml`, endpoint(({ Forms, Submissions }, context) =>
      getOrRedirect(Forms, Submissions, context)
        .then(() => Submissions.getCurrentDefColByIds('xml', context.params.projectId, context.params.xmlFormId, context.params.instanceId, draft))
        .then(getOrNotFound)
        .then((defXml) => xml(defXml))));

    service.get(`${base}/:instanceId`, endpoint(({ Forms, Submissions }, context) =>
      getOrRedirect(Forms, Submissions, context)
        .then(([ , submission ]) => submission)));

    ////////////////////////////////////////////////////////////////////////////////
    // SUBMISSION ATTACHMENTS

    service.get(`${base}/:instanceId/attachments`, endpoint(({ Forms, Submissions, SubmissionAttachments }, context) =>
      getOrRedirect(Forms, Submissions, context)
        .then(([ form, submission ]) => SubmissionAttachments.getCurrentForSubmissionId(form.id, submission.id, draft))));

    service.get(`${base}/:instanceId/attachments/:name`, endpoint(({ s3, Forms, Submissions, SubmissionAttachments }, context) =>
      getOrRedirect(Forms, Submissions, context)
        .then(([ form, submission ]) => SubmissionAttachments.getCurrentBlobByIds(form.id, submission.id, context.params.name, draft))
        .then(getOrNotFound)
        .then((blob) => blobResponse(s3, context.params.name, blob, true))));

    service.post(
      `${base}/:instanceId/attachments/:name`,
      endpoint(async ({ Audits, Blobs, Forms, SubmissionAttachments, Submissions }, { params, headers, auth }, request) => {
        const form = await getForm(params, Forms);
        const verbs = await auth.verbsOn(form);
        if (!verbs.includes('submission.update') && !verbs.includes('submission.create')) {
          throw Problem.user.insufficientRights();
        }
        const canUpdateSubmissions = verbs.includes('submission.update');

        const { id: defId, submitterId, root: isRootSubmissionDef } = await Submissions.getCurrentDefColsByIds(['id', 'submitterId', 'root'], form.projectId, form.xmlFormId, params.instanceId, draft)
          .then(getOrNotFound);
        const oldAttachment = await SubmissionAttachments.getBySubmissionDefIdAndName(defId, params.name)
          .then(getOrNotFound);

        // Authorization for the roles that can only submission.create: they can only upload
        // attachment for their own submissions for which attachment is missing and the Submission
        // is not edited by somebody
        const canUploadAttachment = auth.actor.isDefined() && auth.actor.get().id === submitterId && oldAttachment.blobId === null && isRootSubmissionDef;
        if (!canUpdateSubmissions && !canUploadAttachment) {
          throw Problem.user.insufficientRights();
        }

        const blobId = await Blob.fromStream(request, headers['content-type'] || defaultMimetypeFor(params.name)).then(Blobs.ensure);

        await SubmissionAttachments.attach(defId, params.name, blobId);

        await Audits.log(auth.actor, 'submission.attachment.update', form, {
          instanceId: params.instanceId,
          submissionDefId: defId,
          name: params.name,
          oldBlobId: oldAttachment.blobId,
          newBlobId: blobId
        });

        return success();
      })
    );

    service.delete(
      `${base}/:instanceId/attachments/:name`,
      endpoint(({ Forms, SubmissionAttachments, Submissions }, { params, auth }) =>
        getForm(params, Forms)
          .then((form) => auth.canOrReject('submission.update', form))
          .then((form) => Submissions.getCurrentDefColByIds('id', form.projectId, form.xmlFormId, params.instanceId, draft)
            .then(getOrNotFound)
            .then((defId) => SubmissionAttachments.getBySubmissionDefIdAndName(defId, params.name))
            .then(getOrNotFound)
            .then((attachment) => SubmissionAttachments.clear(attachment, form, params.instanceId)))
          .then(success))
    );

    service.delete(
      `${base}/:rootId/versions/:instanceId/attachments/:name`,
      endpoint(({ Forms, SubmissionAttachments, Submissions }, { params, auth }) =>
        getForm(params, Forms)
          .then((form) => auth.canOrReject('submission.update', form))
          .then((form) => Promise.all([
            SubmissionAttachments.getByFormAndInstanceIdAndName(form.id, params.instanceId, params.name, draft),
            Submissions.verifyVersion(form.id, params.rootId, params.instanceId, draft)
          ])
            .then(([ attachment ]) => attachment)
            .then(getOrNotFound)
            .then((attachment) => SubmissionAttachments.clear(attachment, form, params.instanceId)))
          .then(success))
    );

    ////////////////////////////////////////////////////////////////////////////////
    // VERSIONS

    service.get(`${base}/:rootId/versions`, endpoint(({ Forms, Submissions }, { params, auth, queryOptions }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read'))
        .then((form) => Promise.all([
          Submissions.getDefsByFormAndLogicalId(form.id, params.rootId, draft, queryOptions),
          Submissions.getByIds(params.projectId, params.xmlFormId, params.rootId, draft)
            .then(getOrNotFound)
        ]))
        .then(([ versions ]) => versions)));

    const single = (ext, out) => service.get(`${base}/:rootId/versions/:instanceId${ext}`, endpoint(({ Forms, Submissions }, { params, auth, queryOptions }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read'))
        .then((form) => Promise.all([
          Submissions.getByIds(params.projectId, params.xmlFormId, params.rootId, draft)
            .then(getOrNotFound),
          Submissions.getAnyDefByFormAndInstanceId(form.id, params.instanceId, draft, queryOptions)
            .then(getOrNotFound)
        ]).then(([ , def ]) => out(def)))));
    single('.xml', (def) => xml(def.xml));
    single('', identity);

    service.get(`${base}/:rootId/versions/:instanceId/attachments`, endpoint(({ Forms, Submissions, SubmissionAttachments }, { params, auth }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read'))
        .then((form) => Promise.all([
          SubmissionAttachments.getForFormAndInstanceId(form.id, params.instanceId, draft),
          Submissions.verifyVersion(form.id, params.rootId, params.instanceId, draft)
        ]))
        .then(([ atts ]) => atts)));

    service.get(`${base}/:rootId/versions/:instanceId/attachments/:name`, endpoint(({ s3, Forms, Submissions, SubmissionAttachments }, { params, auth }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read'))
        .then((form) => Promise.all([
          SubmissionAttachments.getBlobByFormAndInstanceId(form.id, params.instanceId, params.name, draft)
            .then(getOrNotFound),
          Submissions.verifyVersion(form.id, params.rootId, params.instanceId, draft)
        ]))
        .then(([ blob ]) => blobResponse(s3, params.name, blob, true))));

    ////////////////////////////////////////////////////////////////////////////////
    // Diffs between all versions of a submission

    service.get(`${base}/:rootId/diffs`, endpoint(({ Forms, Submissions }, { params, auth }) =>
      getForm(params, Forms)
        .then(auth.canOrReject('submission.read'))
        .then((form) => Promise.all([
          Forms.getStructuralFields(form.def.id),
          Submissions.getDefsByFormAndLogicalId(form.id, params.rootId, draft),
          Submissions.getByIds(params.projectId, params.xmlFormId, params.rootId, draft)
            .then(getOrNotFound)
        ]))
        .then(([ structurals, versions ]) => diffSubmissions(structurals, versions))));
  };

  dataOutputs('/projects/:projectId/forms/:xmlFormId/submissions', false, (params, Forms) =>
    Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.PublishedVersion)
      .then(getOrNotFound));

  dataOutputs('/projects/:projectId/forms/:xmlFormId/draft/submissions', true, (params, Forms) =>
    Forms.getByProjectAndXmlFormId(params.projectId, params.xmlFormId, Form.DraftVersion)
      .then(getOrNotFound)
      .then(ensureDef));
};

