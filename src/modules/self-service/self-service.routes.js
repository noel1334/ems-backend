import { Router } from "express";
import { authenticate } from "../../middleware/auth.middleware.js";
import * as c from "./self-service.controller.js";
import { requirePermission } from "../../middleware/permission.middleware.js";

const router = Router();
router.use(authenticate);
router.get("/me", requirePermission("self", "self", "READ"), c.profile);
router.patch("/profile", requirePermission("self", "self", "UPDATE"), c.updateProfile);
router.get("/attendance", requirePermission("self", "self", "READ"), c.attendance);
// These endpoints derive employee identity from the authenticated user; the
// client cannot submit another employee's ID for self-service clock actions.
router.post("/attendance/check-in", requirePermission("self", "self", "UPDATE"), c.checkInAttendance);
router.post("/attendance/check-out", requirePermission("self", "self", "UPDATE"), c.checkOutAttendance);
router.post("/attendance/break/start", requirePermission("self", "self", "UPDATE"), c.startAttendanceBreak);
router.post("/attendance/break/end", requirePermission("self", "self", "UPDATE"), c.endAttendanceBreak);
router.get("/schedule", requirePermission("self", "self", "READ"), c.schedule);
router.get("/leave", requirePermission("self", "self", "READ"), c.leave);
router.get("/payslips", requirePermission("self", "self", "READ"), c.payslips);
export default router;
