// /coding is faculty only; /practice is for students. Both are role-guarded where mounted.
import express, { Router } from 'express';
import * as v from '../../lib/validate.js';

/** A screenshot goes back only after the service has said who may see it. */
const sendPicture = async (req, res, proof) => {
  const picture = await proof.picture(req.user, v.id(req.params.id, 'Screenshot'));
  res.type(picture.mime).sendFile(picture.path, { dotfiles: 'allow', cacheControl: false });
};

export function codingRoutes(coding, proof) {
  const router = Router();
  const id = (req) => v.id(req.params.id, 'Problem');
  const student = (req) => v.id(req.params.userId, 'Student');
  router.get('/review', async (req, res) => res.json(await proof.list(String(req.query.view ?? 'waiting'), null, null, req.query.late === '1', req.query)));
  router.get('/shots/:id', (req, res) => sendPicture(req, res, proof));
  router.get('/', async (req, res) => res.json(await coding.list()));
  const topic = (req) => v.id(req.params.id, 'Topic');
  router.post('/topics', async (req, res) => res.status(201).json(await coding.addTopic(req.user, req.body)));
  router.patch('/topics/:id', async (req, res) => res.json(await coding.renameTopic(topic(req), req.body)));
  router.delete('/topics/:id', async (req, res) => {
    await coding.removeTopic(topic(req));
    res.status(204).end();
  });
  router.post('/topics/:id/assign', async (req, res) => res.json(await coding.assignTopic(req.user, topic(req), req.body)));
  router.post('/topics/:id/deadline', async (req, res) => res.json(await coding.topicDeadline(topic(req), req.body)));
  router.post('/problems', async (req, res) => res.status(201).json(await coding.add(req.user, req.body)));
  // Two hundred written problems are bigger than an ordinary request; parsed only after the role check.
  router.post('/problems/upload', express.json({ limit: '2mb' }), async (req, res) => res.json(await coding.upload(req.user, req.body)));
  router.get('/problems/:id', async (req, res) => res.json(await coding.detail(id(req))));
  router.patch('/problems/:id', async (req, res) => res.json(await coding.change(id(req), req.body)));
  router.delete('/problems/:id', async (req, res) => {
    await coding.remove(id(req));
    res.status(204).end();
  });
  router.post('/problems/:id/assign', async (req, res) => res.json(await coding.assign(req.user, id(req), req.body)));
  router.post('/problems/:id/unassign', async (req, res) => res.json(await coding.unassign(id(req), req.body)));
  router.post('/problems/:id/deadline', async (req, res) => res.json(await coding.deadline(id(req), req.body)));
  router.post('/deadlines', async (req, res) => res.json(await coding.extend(req.body)));
  router.post('/problems/:id/solves/:userId', async (req, res) => {
    await proof.decide(req.user.id, id(req), student(req), req.body);
    res.status(204).end();
  });
  router.post('/problems/:id/solves/:userId/undo', async (req, res) => {
    await proof.undo(id(req), student(req));
    res.status(204).end();
  });
  return router;
}

export function practiceRoutes(coding, proof) {
  const router = Router();
  router.get('/', async (req, res) => res.json(await coding.mine(req.user)));
  router.post('/handle', async (req, res) => res.json(await coding.connect(req.user, req.body)));
  router.post('/handle/verify', async (req, res) => res.json(await coding.verify(req.user)));
  router.delete('/handle', async (req, res) => res.json(await coding.disconnect(req.user)));
  router.post('/check', async (req, res) => res.json(await coding.check(req.user)));
  router.post('/problems/:id/solved', async (req, res) => {
    await proof.send(req.user, v.id(req.params.id, 'Problem'), req.body);
    res.json(await coding.mine(req.user));
  });
  router.get('/shots/:id', (req, res) => sendPicture(req, res, proof));
  router.get('/team/review', async (req, res) => res.json(await proof.leadList(req.user, String(req.query.view ?? 'waiting'), req.query)));
  router.post('/team/assign', async (req, res) => res.json(await coding.leadAssign(req.user, req.body)));
  router.post('/team/unassign', async (req, res) => res.json(await coding.leadUnassign(req.user, req.body)));
  router.post('/team/decide', async (req, res) => {
    await proof.leadDecide(req.user, req.body);
    res.json(await coding.mine(req.user));
  });
  return router;
}
