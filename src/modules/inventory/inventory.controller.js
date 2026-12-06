import { asyncHandler } from "../../common/utils/asyncHandler.js";
import * as service from "./inventory.service.js";
import * as v from "./inventory.validation.js";
const body=(schema,data)=>schema.parse(data);
export const items=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listItems(req.user.companyId,req.query)}}));
export const itemByBarcode=asyncHandler(async(req,res)=>res.json({success:true,data:await service.getItemByBarcode(req.user.companyId,req.params.barcode)}));
export const createItem=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.createItem(req.user.companyId,body(v.itemSchema,req.body),req.user.userId)}));
export const updateItem=asyncHandler(async(req,res)=>res.json({success:true,data:await service.updateItem(req.user.companyId,req.params.id,body(v.itemSchema.partial(),req.body),req.user.userId)}));
export const verify=asyncHandler(async(req,res)=>res.json({success:true,data:await service.verifyEmployee(req.user.companyId,req.user.userId,body(v.verifySchema,req.body),{ipAddress:req.ip,userAgent:req.get("user-agent")})}));
export const transaction=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.createTransaction(req.user.companyId,req.user.userId,body(v.transactionSchema,req.body),{ipAddress:req.ip,userAgent:req.get("user-agent")})}));
export const confirm=asyncHandler(async(req,res)=>res.json({success:true,data:await service.confirmTransaction(req.user.companyId,req.user.employeeId,req.params.id,body(v.confirmSchema,req.body).note,{ipAddress:req.ip,userAgent:req.get("user-agent")})}));
export const dispute=asyncHandler(async(req,res)=>res.json({success:true,data:await service.disputeTransaction(req.user.companyId,req.user.employeeId,req.params.id,body(v.confirmSchema,req.body).note,{ipAddress:req.ip,userAgent:req.get("user-agent")})}));
export const receive=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.receiveStock(req.user.companyId,req.user.userId,body(v.receiveSchema,req.body))}));
export const adjust=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.adjustStock(req.user.companyId,req.user.userId,body(v.adjustSchema,req.body))}));
export const ledger=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listLedger(req.user.companyId,req.query)}}));
export const transactions=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listTransactions(req.user.companyId,req.query)}}));
export const locations=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listLocations(req.user.companyId)}}));
export const createLocation=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.createLocation(req.user.companyId,body(v.locationSchema,req.body),req.user.userId)}));
export const suppliers=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listSuppliers(req.user.companyId)}}));
export const createSupplier=asyncHandler(async(req,res)=>res.status(201).json({success:true,data:await service.createSupplier(req.user.companyId,body(v.supplierSchema,req.body),req.user.userId)}));
export const employeeTransactions=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listEmployeeTransactions(req.user.companyId,req.user.employeeId)}}));

export const cancel=asyncHandler(async(req,res)=>res.json({success:true,data:await service.cancelTransaction(req.user.companyId,req.user.userId,req.params.id,{ipAddress:req.ip,userAgent:req.get("user-agent")})}));

export const employeeOptions=asyncHandler(async(req,res)=>res.json({success:true,data:{items:await service.listEmployeesForInventory(req.user.companyId)}}));
