import { getCompanyId } from "./payroll.service.js";
import { listSalaryDeductions, createSalaryDeduction, createSalaryDeductionBatch, approveSalaryDeduction, rejectSalaryDeduction, deleteSalaryDeduction } from "./salary-deduction.service.js";
const ok=(res,data,status=200)=>res.status(status).json({success:true,data});
export const list=async(req,res)=>ok(res,await listSalaryDeductions(getCompanyId(req),req.validatedQuery??req.query));
export const create=async(req,res)=>ok(res,await createSalaryDeduction(getCompanyId(req),req.user.userId,req.body),201);
export const batchCreate=async(req,res)=>ok(res,await createSalaryDeductionBatch(getCompanyId(req),req.user.userId,req.body),201);
export const approve=async(req,res)=>ok(res,await approveSalaryDeduction(getCompanyId(req),req.user.userId,req.params.id));
export const reject=async(req,res)=>ok(res,await rejectSalaryDeduction(getCompanyId(req),req.user.userId,req.params.id,req.body.reason));
export const remove=async(req,res)=>ok(res,await deleteSalaryDeduction(getCompanyId(req),req.user.userId,req.params.id));
