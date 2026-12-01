/**
 * Kurye API — alt router'lar routes/api/courier/ altında.
 *
 * NOT: orders.courier_id ve courier_tasks.courier_id users.id'yi referans alır (couriers.id DEĞİL). Bu klasördeki
 * "courierId" her zaman kurye kullanıcısının users.id değeridir; couriers.id yalnızca panel URL'lerinde kullanılır.
 */
const express = require("express");
const { requireRole, requireCourierApproved } = require("../../middleware/auth");
const router = express.Router();

router.use(requireRole('courier'), requireCourierApproved);

router.use(require("./courier/taskActions"));
router.use(require("./courier/taskList"));
router.use(require("./courier/profile"));
router.use(require("./courier/reports"));

module.exports = router;
