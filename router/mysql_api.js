const { query } = require("express");
const { db_Insert, db_Select, db_Delete } = require("../model/mysqlModel");
const bcrypt = require("bcrypt");
const fs = require('fs');
const path = require('path');
const { saveFile } = require("../module/upload");
const multer = require('multer');

const upload = multer().array('files');

const sqlRouter = require("express").Router(),
  dateFormat = require("dateformat");

sqlRouter.get("/branch_dtls", async (req, res) => {
  var data = req.query;

  var select = 'sl_no , branch_name',
    table_name = 'md_branch',
    whr = null,
    order = null;
  var res_dt = await db_Select(select, table_name, whr, order)
  res.send(res_dt)
});
// ************************************************************************************************

sqlRouter.get("/loan_type_dtls", async (req, res) => {
  var data = req.query;

  var select = 'sl_no , loan_type',
    table_name = 'md_loan_type',
    whr = null,
    order = null;
  var res_dt = await db_Select(select, table_name, whr, order)
  res.send(res_dt)
});
// ***************************************************************************************************

const Max_appNo = () => {
  return new Promise(async (resolve, reject) => {
    var select = "ifnull(max(application_no), '0')",
    table_name = "td_loan_application",
    where = null;
    order = null;
    var res_dt = await db_Select(select,table_name,where,order);
    resolve(res_dt);
  });
}
//*******************************************************************************************************************

sqlRouter.post("/insert_loan_dtls", async (req, res) => {
  var data = req.body;
  console.log(data,'dt');
  
  files = req.files ? req.files.file_path : null;
  // console.log(files,'sssssssss');
  
  // docs = req.docs ? req.docs.file_name : null;
  // console.log(data,'data');
  var max_app = Max_appNo()
  // console.log(max_app, "kkkkkkkkkk");
  var current_datetime = new Date(),
  receipt = Math.floor(current_datetime.getTime() / 1000),
  datetime = dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss"),
  date = dateFormat(new Date(), "yyyy-mm-dd");
  year = new Date().getFullYear();
  year1 = year.toString();
  new_id = year1.padEnd(10,"0");
  // console.log(new_id);

  var select1 = "IF(MAX(SUBSTRING(application_no, -6)) > 0, LPAD(MAX(cast(SUBSTRING(application_no, -6) as unsigned))+1, 6, '0'), '000001') max_form",
  table_name1 = "td_loan_application",
  whr1 = `SUBSTRING(application_no, 1, 4) = YEAR(now())`,
  order1 = null;
  var res_dt1 = await db_Select(select1, table_name1, whr1, order1);
  // var lastrow = res_dt1.msg[0].app_no
  // var newId = parseInt(lastrow) + 1
  var newId = `${year}${res_dt1.msg[0].max_form}`

  // console.log(newId);

  
  if(res_dt1.suc > 0){
    var table_name = "td_loan_application",

      fields = data.application_no > 0 ? `member_id='${data.member_id}', member_name='${data.member_name}', father_name='${data.father_name}', gender='${data.gender}', dob='${data.dob}', member_dt='${data.member_dt}', email='${data.email}', mobile_no='${data.mobile_no}', memb_address='${data.memb_address}', branch_code='${data.branch_code}', loan_type='${data.loan_type}', loan_amt='${data.loan_amt}', loan_period='${data.loan_period}', modified_by='${data.created_by}', modified_at='${datetime}'` : "(application_dt, application_no, member_id, member_name, father_name, gender, dob, member_dt, email, mobile_no, memb_address, branch_code, loan_type, loan_amt, loan_period, created_by, created_at)",
      values =  `('${datetime}', '${newId}', ${data.member_id}, '${data.member_name}', '${data.father_name}', '${data.gender}', '${data.dob}', '${data.member_dt}', '${data.email}', '${data.mobile_no}', '${data.memb_address}', '${data.branch_code}', '${data.loan_type}', '${data.loan_amt}', '${data.loan_period}', '${data.created_by}', '${datetime}')`,
      whr = data.application_no > 0 ? `application_no=${data.application_no}` : null,
      flag = data.application_no > 0 ? 1 : 0;
    var res_dt = await db_Insert(table_name, fields, values, whr, flag);
    // console.log(res_dt,'res');
  
  
    if(files !== null){
      var fileData = JSON.parse(data.file_name)
      if(res_dt.suc > 0 && files){
        if(Array.isArray(files)){
          var i = 0
          for(let fdt of files){
            var file_dt = await data.application_no > 0 ? saveFile(fdt, data.application_no, data.member_id, fileData[i].l_file_name, data.user_id) : saveFile(fdt, newId, data.member_id, fileData[i].l_file_name, data.user_id)
            // console.log(file_dt);
            i++
          }
        }else{
          var file_dt = await data.application_no>0 ?  saveFile(files, data.application_no, data.member_id, fileData[0].l_file_name, data.user_id) :  saveFile(files, newId, data.member_id, fileData[0].l_file_name, data.user_id)
        }
      }
    }

    if(data.application_no > 0){

    }else{
      var select = "id,branch_code",
      table_name = "md_users",
      where = `user_type = '5' AND branch_code = '${data.branch_code}' AND user_approve = '1'`,
      order = null;
      var user_data = await db_Select(select,table_name,where,order);
      console.log(user_data,'user');
      
  
      var table_name = "td_forward",
        fields = "(application_no, forwarded_dt, forwarded_by, by_brn, forwarded_to, to_brn, application_status, created_by, created_dt)",
        values =  `('${newId}', '${datetime}', '8', '${data.branch_code}', '${user_data.msg[0].id}', '${user_data.msg[0].branch_code}', 'P', '${data.member_name}', '${datetime}')`,
        whr = null,
        flag = 0;
      var fwd_dt = await db_Insert(table_name, fields, values, whr, flag);
    }
  }


  const app_id = "app_id"
  data.application_no > 0 ? null : res_dt[app_id] = newId
  res.send(res_dt) 
});
// ##############################################################################################

// Login for all roles is handled by POST /auth/login (router/auth_api.js)
// *******************************************************************************************************

  sqlRouter.get("/select_br_manager", async (req, res) => {
    var data = req.query;
  
    var select = 'a.id, a.first_name, a.last_name, b.branch_code, c.branch_name',
      table_name = 'md_users a, td_loan_application b, md_branch c',
      whr = `b.branch_code=c.sl_no and c.sl_no=a.branch_code and b.application_no=${data.application_no}`,
      order = null;
    var res_dt = await db_Select(select, table_name, whr, order)
    res.send(res_dt)
});

sqlRouter.get("/fetch_loan_dtls", async (req, res) => {
  var data = req.query;

var select = 'max(a.forwarded_dt) last_fwd_dt,a.application_no,b.member_name',
table_name = 'td_forward a,td_loan_application b',
whr = `a.application_no = b.application_no AND a.forwarded_to = '${data.user_id}' ${data.application_no > 0 ? `AND a.application_no=${data.application_no}` : ''}`,
order = `Group by a.application_no,b.member_name`;
var dt = await db_Select(select,table_name,whr,order)

if(data.application_no > 0){
  if(dt.suc > 0 && dt.msg.length > 0){
    var select = 'a.*,b.*,d.branch_name,e.loan_type loan_type_name,e.sl_no loan_type',
    table_name = 'td_loan_application a, td_forward b, md_branch d, md_loan_type e',
    whr =  `a.application_no = b.application_no 
        AND a.branch_code = d.sl_no
        AND a.loan_type = e.sl_no
        AND  a.application_no = '${data.application_no}'
        AND  b.forwarded_to = '${data.user_id}'
        AND b.forwarded_dt = '${dateFormat(new Date(dt.msg[0].last_fwd_dt), "yyyy-mm-dd HH:MM:ss")}'`,
    order = `ORDER BY a.created_by`;
    var res_dt = await db_Select(select, table_name, whr, order)
    // console.log(res_dt);

    dt.msg[0]['pending_dtls'] = res_dt.suc > 0 ? res_dt.msg : []

    var select = `@a:=@a+1 sl_no,b.remarks,b.forwarded_dt, CONCAT(c.first_name, ' ', c.last_name) fwd_name, CONCAT(d.first_name, ' ', d.last_name) fwd_to_name,b.application_status`,
      table_name = "(SELECT @a:= 0) AS a, td_forward b, md_users c,  md_users d",
      whr = `b.forwarded_by=c.id AND  b.forwarded_to=d.id AND b.application_no = '${data.application_no}'`,
      order = `ORDER BY b.forwarded_dt`;
      var reject_dt = await db_Select(select, table_name, whr, order);
      
      dt.msg[0]["reject_dt"] = reject_dt.suc > 0 ? (reject_dt.msg.length > 0 ? reject_dt.msg : []) : [];
  }
}
res.send(dt)

});

// ******************************************************************************************************


sqlRouter.get("/fetch_forward_dtls", async (req, res) => {
  var data = req.query;
  
  var select = `a.*,b.*,d.branch_name,e.loan_type loan_type_name,e.sl_no loan_type`,
table_name = 'td_loan_application a, td_forward b, md_branch d, md_loan_type e',
whr =  `a.application_no = b.application_no 
     AND a.branch_code = d.sl_no
     AND a.loan_type = e.sl_no
    AND b.application_status = 'A'
    AND b.forwarded_to = '${data.user_id}' ${data.application_no > 0 ? `AND a.application_no = '${data.application_no}'` : ''}`,
order = `HAVING (SELECT COUNT(*) FROM td_upload_file b WHERE a.application_no=b.application_no) > 0`;
var res_dt = await db_Select(select, table_name, whr, order)

if(res_dt.msg.length > 0){

  var select = `@a:=@a+1 sl_no,b.remarks,b.forwarded_dt, CONCAT(c.first_name, ' ', c.last_name) fwd_name, CONCAT(d.first_name, ' ', d.last_name) fwd_to_name,b.application_status`,
  table_name = "(SELECT @a:= 0) AS a, td_forward b, md_users c,  md_users d",
  whr = `b.forwarded_by=c.id AND  b.forwarded_to=d.id AND b.application_no = '${data.application_no}'`,
  order = `ORDER BY b.forwarded_dt`;
  var reject_dt = await db_Select(select, table_name, whr, order);
  
  res_dt.msg[0]["reject_dt"] =
  reject_dt.suc > 0 ? (reject_dt.msg.length > 0 ? reject_dt.msg : []) : [];
    res.send(res_dt)
}else{
  res.send(res_dt)
}
  // res.send(res_dt)
});

// ******************************************************************************************************


sqlRouter.post("/forward_brn_manager", async (req, res) =>{
  var data = req.body;
  console.log(data,'dd');
  datetime = dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss");

  var select = "a.sl_no",
  table_name = "td_forward a",
  where = `a.application_no = '${data.application_no}' AND a.forwarded_to = '${data.user_id}' AND a.forwarded_dt = (SELECT MAX(b.forwarded_dt) FROM td_forward b WHERE b.application_no = a.application_no AND b.forwarded_to = a.forwarded_to)`,
  order = null;
  var branch_data = await db_Select(select,table_name,where,order);
  // console.log(branch_data.msg,'user');
  
  var table_name = "td_forward",
  fields = "(application_no, forwarded_dt, forwarded_by, by_brn, forwarded_to, to_brn, application_status, remarks, created_by, created_dt)",
  values =  `('${data.application_no}', '${datetime}', '${data.user_id}', '${data.fwd_brn}', '${data.brn_mgr_id}', '${data.brn_code}', 'P', '${data.remarks}', '${data.created_by}', '${datetime}')`,
  whr = null,
  flag = 0;
var fwd_brn_dt = await db_Insert(table_name, fields, values, whr, flag);

var table_name = "td_forward",
fields = `application_status = '${data.application_status}',modified_by = '${data.user_id}', modified_dt = '${datetime}'`,
values =  null,
whr = `sl_no=${branch_data.suc > 0 ? branch_data.msg[0].sl_no : 0}`,
flag = 1;
var final_dt_1 = await db_Insert(table_name, fields, values, whr, flag);
res.send(final_dt_1)
})

// ******************************************************************************************************

sqlRouter.get('/get_brn_manager', async (req, res) => {
 var data = req.query;

 var select = "*",
 table_name = "md_users",
 whr = `branch_code = '${data.brn_code}' AND user_type = '4'`,
 order = null;
 var brn_dt = await db_Select(select, table_name, whr, order);
 res.send(brn_dt);
})

// ****************************************************************************************
sqlRouter.post("/upload_file", async (req, res) => {
  var data = req.body
  var file = req.files
//  console.log(file,'ss');
 var res_dt = await saveFile(file.file_path,data.application_no,data.member_id,data.file_name)
//  console.log(res_dt,'pppp');
 var file_name = "file_name"
 
 res.send(res_dt)
 });

module.exports = {sqlRouter}

// **************************************************************************************
// Need to Modify

sqlRouter.post("/insert_fwd_dtls", async (req, res) => {
    var data = req.body;
    datetime = dateFormat(new Date(), "yyyy-mm-dd HH:MM:ss"),
    date = dateFormat(new Date(), "yyyy-mm-dd");
    var forwarded_to = data.forwarded_by>0 ? data.forwarded_by - 1 : 0
    var table_name = "td_forward",
      fields = "(application_no, forwarded_dt, forwarded_by, approve_flag, forwarded_to, created_by, created_dt)",
      values = `(${data.application_no}, date('${date}'), '${data.forwarded_by}', 'Y', '${forwarded_to}', '${data.forwarded_by}', '${datetime}')`,
      whr = null,
      flag = 0;
    var res_dt = await db_Insert(table_name, fields, values, whr, flag);
    res.send(res_dt)
});

// ********************************************************************************************************

sqlRouter.post("/update_file", async (req, res) => {
  var data = req.body;
  // console.log(data,'data');
  var res_dt = await db_Delete("td_upload_file", `sl_no = ${data.sl_no} and application_no = '${data.application_no}'`);
  res.send(res_dt);
})


sqlRouter.post("/file_details", async (req, res) => {
  var data = req.body;

  var select = 'sl_no, application_no, file_name, file_path',
      table_name = 'td_upload_file',
      whr = data.application_no > 0 ? `application_no = ${data.application_no}` : "",
      order = null;
    var res_dt = await db_Select(select, table_name, whr, order)
    res.send(res_dt)
})