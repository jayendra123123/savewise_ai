import { Router } from 'express';
import { TodoController } from '../controllers/todoController';
import { requireAuth } from '../middleware/authMiddleware';
import dailyLogRoutes from './dailyLogRoutes';

const router = Router();

// Enforce authentication on all todo operations
router.use(requireAuth);
router.use(dailyLogRoutes);

router.get('/', TodoController.getTodos);
router.get('/reminder-schedule', TodoController.getReminderSchedule);
router.post('/', TodoController.createTodo);
router.put('/:id', TodoController.updateTodo);
router.patch('/:id/toggle', TodoController.toggleTodo);
router.delete('/:id', TodoController.deleteTodo);
router.delete('/completed/all', TodoController.clearCompleted);
router.post('/evaluate-reminders', TodoController.evaluateReminders);

export default router;
